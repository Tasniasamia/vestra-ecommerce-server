import { query } from "../config/db";

export interface SocialMediaLink {
  name: string;
  link: string;
}

export interface SiteSettingsRecord {
  id: number;
  site_name: string;
  site_email: string;
  site_phone: string;
  site_logo: string;
  site_address: string;
  site_description: string;
  site_footer: string;
  client_side_url: string;
  server_side_url: string;
  social_media_link: SocialMediaLink[];
  sslcommerze_store_id: string;
  sslcommerze_store_password: string;
  sslcommerze_success_url: string;
  sslcommerze_failed_url: string;
  sslcommerze_cancel_url: string;
  stripe_publishable_key: string;
  stripe_secret_key: string;
  stripe_success_url: string;
  stripe_failed_url: string;
  stripe_cancel_url: string;
  stripe_webhook_secret: string;
  created_at: string;
  updated_at: string;
}

export interface PageSettingRecord {
  id: number;
  slug: string;
  content: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export function toSiteSettingsResponse(s: SiteSettingsRecord, includeSecrets = false) {
  const base = {
    id: Number(s.id),
    site_name: s.site_name,
    site_email: s.site_email,
    site_phone: s.site_phone,
    site_logo: s.site_logo,
    site_address: s.site_address,
    site_description: s.site_description,
    site_footer: s.site_footer,
    client_side_url: s.client_side_url,
    server_side_url: s.server_side_url,
    social_media_link: Array.isArray(s.social_media_link) ? s.social_media_link : [],
    stripe_publishable_key: s.stripe_publishable_key,
    created_at: s.created_at,
    updated_at: s.updated_at,
  };

  if (!includeSecrets) return base;

  return {
    ...base,
    sslCommerze_store_id: s.sslcommerze_store_id,
    sslCommerze_store_password: s.sslcommerze_store_password,
    sslCommerze_success_url: s.sslcommerze_success_url,
    sslCommerze_failed_url: s.sslcommerze_failed_url,
    sslCommerze_cancel_url: s.sslcommerze_cancel_url,
    stripe_secret_key: s.stripe_secret_key,
    stripe_success_url: s.stripe_success_url,
    stripe_failed_url: s.stripe_failed_url,
    stripe_cancel_url: s.stripe_cancel_url,
    stripe_webhook_secret: s.stripe_webhook_secret,
  };
}

export const SiteSettingsModel = {
  async ensureTable(): Promise<void> {
    await query(`
      CREATE TABLE IF NOT EXISTS site_settings (
        id                         BIGSERIAL PRIMARY KEY,
        site_name                  VARCHAR(160) NOT NULL DEFAULT 'VESTRA',
        site_email                 VARCHAR(255) NOT NULL DEFAULT '',
        site_phone                 VARCHAR(64) NOT NULL DEFAULT '',
        site_logo                  TEXT NOT NULL DEFAULT '',
        site_address               TEXT NOT NULL DEFAULT '',
        site_description           TEXT NOT NULL DEFAULT '',
        site_footer                TEXT NOT NULL DEFAULT '',
        client_side_url            TEXT NOT NULL DEFAULT '',
        server_side_url            TEXT NOT NULL DEFAULT '',
        social_media_link          JSONB NOT NULL DEFAULT '[]'::jsonb,
        sslcommerze_store_id       VARCHAR(255) NOT NULL DEFAULT '',
        sslcommerze_store_password VARCHAR(255) NOT NULL DEFAULT '',
        sslcommerze_success_url    TEXT NOT NULL DEFAULT '',
        sslcommerze_failed_url     TEXT NOT NULL DEFAULT '',
        sslcommerze_cancel_url     TEXT NOT NULL DEFAULT '',
        stripe_publishable_key     VARCHAR(255) NOT NULL DEFAULT '',
        stripe_secret_key          VARCHAR(255) NOT NULL DEFAULT '',
        stripe_success_url         TEXT NOT NULL DEFAULT '',
        stripe_failed_url          TEXT NOT NULL DEFAULT '',
        stripe_cancel_url          TEXT NOT NULL DEFAULT '',
        stripe_webhook_secret      VARCHAR(255) NOT NULL DEFAULT '',
        created_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS page_settings (
        id         BIGSERIAL PRIMARY KEY,
        slug       VARCHAR(120) NOT NULL UNIQUE,
        content    JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
  },

  async getOrCreate(): Promise<SiteSettingsRecord> {
    const existing = await query<SiteSettingsRecord>(
      "SELECT * FROM site_settings ORDER BY id ASC LIMIT 1",
    );
    if (existing.rows[0]) return existing.rows[0];

    const created = await query<SiteSettingsRecord>(
      `INSERT INTO site_settings (site_name, site_description, site_footer)
       VALUES ('VESTRA', 'Architectural technical menswear & tailored essentials.', '© VESTRA Atelier. All rights reserved.')
       RETURNING *`,
    );
    return created.rows[0];
  },

  async upsert(input: Record<string, unknown>): Promise<SiteSettingsRecord> {
    const current = await this.getOrCreate();

    const columnMap: Record<string, string> = {
      site_name: "site_name",
      site_email: "site_email",
      site_phone: "site_phone",
      site_logo: "site_logo",
      site_address: "site_address",
      site_description: "site_description",
      site_footer: "site_footer",
      client_side_url: "client_side_url",
      server_side_url: "server_side_url",
      social_media_link: "social_media_link",
      sslCommerze_store_id: "sslcommerze_store_id",
      sslCommerze_store_password: "sslcommerze_store_password",
      sslCommerze_success_url: "sslcommerze_success_url",
      sslCommerze_failed_url: "sslcommerze_failed_url",
      sslCommerze_cancel_url: "sslcommerze_cancel_url",
      stripe_publishable_key: "stripe_publishable_key",
      stripe_secret_key: "stripe_secret_key",
      stripe_success_url: "stripe_success_url",
      stripe_failed_url: "stripe_failed_url",
      stripe_cancel_url: "stripe_cancel_url",
      stripe_webhook_secret: "stripe_webhook_secret",
    };

    const fields: string[] = [];
    const values: unknown[] = [current.id];
    let idx = 2;

    for (const [key, col] of Object.entries(columnMap)) {
      if (input[key] !== undefined) {
        if (col === "social_media_link") {
          fields.push(`${col} = $${idx++}::jsonb`);
          values.push(JSON.stringify(input[key]));
        } else {
          fields.push(`${col} = $${idx++}`);
          values.push(input[key]);
        }
      }
    }

    if (fields.length === 0) return current;
    fields.push("updated_at = NOW()");

    const { rows } = await query<SiteSettingsRecord>(
      `UPDATE site_settings SET ${fields.join(", ")} WHERE id = $1 RETURNING *`,
      values,
    );
    return rows[0];
  },

  async getPageBySlug(slug: string): Promise<PageSettingRecord | null> {
    const { rows } = await query<PageSettingRecord>(
      "SELECT * FROM page_settings WHERE LOWER(slug) = LOWER($1) LIMIT 1",
      [slug],
    );
    return rows[0] ? { ...rows[0], id: Number(rows[0].id) } : null;
  },

  async upsertPage(slug: string, content: Record<string, unknown>): Promise<PageSettingRecord> {
    const { rows } = await query<PageSettingRecord>(
      `INSERT INTO page_settings (slug, content)
       VALUES (LOWER($1), $2::jsonb)
       ON CONFLICT (slug) DO UPDATE
       SET content = EXCLUDED.content, updated_at = NOW()
       RETURNING *`,
      [slug, JSON.stringify(content)],
    );
    return { ...rows[0], id: Number(rows[0].id) };
  },
};
