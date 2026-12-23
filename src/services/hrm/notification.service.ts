import { query } from "../../config/db";
import { HrmActivityModel } from "../../models/hrm/activity.model";
import type { PermissionAction, PermissionModule } from "../../types";
import { sendHrmEmail } from "../mail.service";

const ACTION_COLUMN: Record<PermissionAction, string> = {
  view: "can_view",
  create: "can_create",
  update: "can_update",
  delete: "can_delete",
};

export interface NotifyInput {
  userId: string;
  type: string;
  title: string;
  body: string;
  link?: string | null;
  email?: boolean;
  emailSubject?: string;
  emailLines?: string[];
  emailActionUrl?: string;
  emailActionLabel?: string;
}

interface RecipientRow {
  id: string;
  email: string;
  full_name: string;
}

async function loadRecipient(userId: string): Promise<RecipientRow | null> {
  const { rows } = await query<RecipientRow>(
    "SELECT id, email, full_name FROM users WHERE id = $1 AND is_active = TRUE LIMIT 1",
    [userId],
  );
  return rows[0] ?? null;
}

export const HrmNotificationService = {
  async notifyUser(input: NotifyInput): Promise<void> {
    await HrmActivityModel.createNotification({
      userId: input.userId,
      type: input.type,
      title: input.title,
      body: input.body,
      link: input.link ?? null,
    });

    if (!input.email) return;
    const recipient = await loadRecipient(input.userId);
    if (!recipient) return;
    // Deliver the email asynchronously so a slow or unavailable SMTP server
    // never delays the API response. The in-app notification is already saved.
    void sendHrmEmail({
      to: recipient.email,
      fullName: recipient.full_name,
      subject: input.emailSubject ?? input.title,
      heading: input.title,
      lines: input.emailLines ?? [input.body],
      actionUrl: input.emailActionUrl,
      actionLabel: input.emailActionLabel,
    }).catch((err) => {
      console.error(
        `Failed to send HRM notification email to user ${input.userId}:`,
        err instanceof Error ? err.message : "unknown error",
      );
    });
  },

  async notifyRecipients(
    recipients: RecipientRow[],
    input: Omit<NotifyInput, "userId">,
  ): Promise<void> {
    for (const recipient of recipients) {
      await this.notifyUser({ ...input, userId: recipient.id });
    }
  },

  /** Resolve active admins plus active employees holding a specific permission. */
  async permissionRecipients(
    moduleKey: PermissionModule,
    action: PermissionAction,
    excludeUserId?: string,
  ): Promise<RecipientRow[]> {
    const column = ACTION_COLUMN[action];
    const params: unknown[] = [moduleKey];
    let excludeSql = "";
    if (excludeUserId) {
      params.push(excludeUserId);
      excludeSql = "AND u.id <> $2";
    }
    const { rows } = await query<RecipientRow>(
      `SELECT DISTINCT u.id, u.email, u.full_name
       FROM users u
       LEFT JOIN employees e ON e.user_id = u.id
       LEFT JOIN employee_permissions ep
         ON ep.user_id = u.id AND ep.module_key = $1 AND ep.${column} = TRUE
       WHERE u.is_active = TRUE
         ${excludeSql}
         AND (
           u.role = 'admin'
           OR (u.role = 'employee' AND e.status = 'active' AND ep.user_id IS NOT NULL)
         )
       ORDER BY u.email ASC`,
      params,
    );
    return rows;
  },

  async notifyPermissionHolders(
    moduleKey: PermissionModule,
    action: PermissionAction,
    input: Omit<NotifyInput, "userId"> & { excludeUserId?: string },
  ): Promise<void> {
    const recipients = await this.permissionRecipients(moduleKey, action, input.excludeUserId);
    const { excludeUserId: _exclude, ...payload } = input;
    await this.notifyRecipients(recipients, payload);
  },
};
