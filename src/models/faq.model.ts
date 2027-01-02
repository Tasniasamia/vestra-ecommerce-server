import { query } from "../config/db";
import { QueryBuilder } from "../utils/query-builder";
import type { LocalizedString } from "./translation.model";

export interface FaqRecord {
  id: number;
  question: LocalizedString;
  answer: LocalizedString;
  category: string;
  sort_order: number;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

function mapFaq(r: FaqRecord): FaqRecord {
  return {
    ...r,
    id: Number(r.id),
    sort_order: Number(r.sort_order),
    question: r.question ?? {},
    answer: r.answer ?? {},
  };
}

export const FaqModel = {
  async ensureTable(): Promise<void> {
    await query(`
      CREATE TABLE IF NOT EXISTS faqs (
        id         BIGSERIAL PRIMARY KEY,
        question   JSONB NOT NULL DEFAULT '{}'::jsonb,
        answer     JSONB NOT NULL DEFAULT '{}'::jsonb,
        category   VARCHAR(64) NOT NULL DEFAULT 'general',
        sort_order INT NOT NULL DEFAULT 0,
        is_active  BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
  },

  async list(filters: {
    activeOnly?: boolean;
    category?: string;
    search?: string;
    page: number;
    limit: number;
    sortBy?: string;
    sortDir?: "asc" | "desc";
  }): Promise<{ items: FaqRecord[]; total: number }> {
    const qb = QueryBuilder.fromParams(
      {
        page: filters.page,
        limit: filters.limit,
        search: filters.search,
        sortBy: filters.sortBy ?? "sort_order",
        sortDir: filters.sortDir ?? "asc",
      },
      {
        defaultSortBy: "sort_order",
        defaultSortDir: "asc",
        allowedSortFields: ["sort_order", "id", "created_at", "category"],
      },
    );

    if (filters.activeOnly) {
      qb.exact("is_active", true);
    }
    qb.exactILike("category", filters.category);
    qb.search([], { jsonbFields: ["question", "answer"] });

    const built = qb.build();

    const countResult = await query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM faqs ${built.where}`,
      built.values,
    );
    const total = Number(countResult.rows[0]?.count ?? 0);

    // Secondary sort by id for stable ordering
    const orderClause =
      built.orderClause.includes("sort_order")
        ? `${built.orderClause}, id DESC`
        : built.orderClause;

    const { rows } = await query<FaqRecord>(
      `SELECT * FROM faqs ${built.where}
       ${orderClause}
       ${built.limitClause}`,
      built.valuesWithPagination,
    );

    return { items: rows.map(mapFaq), total };
  },

  async findById(id: number): Promise<FaqRecord | null> {
    const { rows } = await query<FaqRecord>("SELECT * FROM faqs WHERE id = $1 LIMIT 1", [id]);
    return rows[0] ? mapFaq(rows[0]) : null;
  },

  async create(input: {
    question: LocalizedString;
    answer: LocalizedString;
    category?: string;
    sortOrder?: number;
    isActive?: boolean;
  }): Promise<FaqRecord> {
    const { rows } = await query<FaqRecord>(
      `INSERT INTO faqs (question, answer, category, sort_order, is_active)
       VALUES ($1::jsonb, $2::jsonb, $3, $4, $5)
       RETURNING *`,
      [
        JSON.stringify(input.question),
        JSON.stringify(input.answer),
        input.category ?? "general",
        input.sortOrder ?? 0,
        input.isActive ?? true,
      ],
    );
    return mapFaq(rows[0]);
  },

  async update(
    id: number,
    input: {
      question?: LocalizedString;
      answer?: LocalizedString;
      category?: string;
      sortOrder?: number;
      isActive?: boolean;
    },
  ): Promise<FaqRecord | null> {
    const fields: string[] = [];
    const values: unknown[] = [id];
    let idx = 2;

    // Merge JSONB translations instead of overwriting so other languages survive.
    if (input.question !== undefined) {
      fields.push(`question = faqs.question || $${idx++}::jsonb`);
      values.push(JSON.stringify(input.question));
    }
    if (input.answer !== undefined) {
      fields.push(`answer = faqs.answer || $${idx++}::jsonb`);
      values.push(JSON.stringify(input.answer));
    }
    if (input.category !== undefined) {
      fields.push(`category = $${idx++}`);
      values.push(input.category);
    }
    if (input.sortOrder !== undefined) {
      fields.push(`sort_order = $${idx++}`);
      values.push(input.sortOrder);
    }
    if (input.isActive !== undefined) {
      fields.push(`is_active = $${idx++}`);
      values.push(input.isActive);
    }

    if (fields.length === 0) return this.findById(id);
    fields.push("updated_at = NOW()");

    const { rows } = await query<FaqRecord>(
      `UPDATE faqs SET ${fields.join(", ")} WHERE id = $1 RETURNING *`,
      values,
    );
    return rows[0] ? mapFaq(rows[0]) : null;
  },

  async delete(id: number): Promise<boolean> {
    const res = await query("DELETE FROM faqs WHERE id = $1", [id]);
    return (res.rowCount ?? 0) > 0;
  },
};
