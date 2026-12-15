/**
 * Reusable SQL Query Builder for Express + pg (PostgreSQL).
 *
 * Mirrors the Go query builder pattern (internal/utils/query):
 * - Parse common list query params (page, limit, search, sort, dynamic filters, ranges)
 * - Apply search across string + JSONB columns
 * - Exact-match filters, price/date ranges, sorting, pagination
 *
 * Usage (in any Model.list):
 *
 *   const qb = QueryBuilder.fromRequest(req, {
 *     defaultSortBy: "created_at",
 *     defaultSortDir: "desc",
 *     defaultLimit: 20,
 *     maxLimit: 100,
 *     allowedSortFields: ["created_at", "price", "name", "sort_order", "id"],
 *     // columns that must never be used as dynamic exact filters
 *     reservedParams: ["category", "type"], // already handled specially if needed
 *   });
 *
 *   qb.search(["p.slug", "p.product_type"], {
 *     jsonbFields: ["p.name", "p.title"],
 *     // optional: lang for JSONB ->> 'en'
 *     lang: req.query.lang as string | undefined,
 *   });
 *   qb.exact("p.status", "enable");           // fixed
 *   qb.exact("p.category_id", filters.categoryId);
 *   qb.ilike("c.slug", filters.categorySlug); // case-insensitive equality via ILIKE or =
 *   qb.priceRange("p.price", qb.params.minPrice, qb.params.maxPrice);
 *   qb.dateRange("p.created_at", qb.params.fromDate, qb.params.toDate);
 *   // dynamic filters from ?status=enable&product_type=hoodie
 *   qb.applyDynamicFilters({ columnPrefix: "p.", map: { status: "status", product_type: "product_type" } });
 *
 *   const { where, values, limitClause, orderClause } = qb.build();
 *   // then:
 *   // SELECT COUNT(*) FROM ... ${where}
 *   // SELECT ... FROM ... ${where} ${orderClause} ${limitClause}
 */

import type { Request } from "express";

export type SortDir = "asc" | "desc";

export interface ParsedQueryParams {
  page: number;
  limit: number;
  search: string;
  sortBy: string;
  sortDir: SortDir;
  /** Dynamic key=value filters from query string (excluding reserved keys). */
  filters: Record<string, string | number | boolean>;
  minPrice?: number;
  maxPrice?: number;
  fromDate?: string;
  toDate?: string;
  /** Raw lang (for JSONB ->> lang search). */
  lang?: string;
}

export interface QueryBuilderOptions {
  defaultPage?: number;
  defaultLimit?: number;
  maxLimit?: number;
  defaultSortBy?: string;
  defaultSortDir?: SortDir;
  /** Whitelist of columns allowed in ORDER BY (prevents SQL injection). */
  allowedSortFields?: string[];
  /**
   * Query keys that should NOT become dynamic exact filters
   * (page/limit/search/sort_* / ranges are always reserved).
   */
  reservedParams?: string[];
}

const ALWAYS_RESERVED = new Set([
  "page",
  "limit",
  "search",
  "sort_by",
  "sort_dir",
  "sortBy",
  "sortDir",
  "min_price",
  "max_price",
  "from_date",
  "to_date",
  "lang",
]);

function parseScalar(value: string): string | number | boolean {
  if (value === "true") return true;
  if (value === "false") return false;
  // prefer integer when the whole string is an integer
  if (/^-?\d+$/.test(value)) {
    const n = Number(value);
    if (Number.isSafeInteger(n)) return n;
  }
  // float
  if (/^-?\d+\.\d+$/.test(value)) {
    const n = Number(value);
    if (!Number.isNaN(n)) return n;
  }
  return value;
}

function getQueryValue(q: Request["query"], key: string): string | undefined {
  const v = q[key];
  if (v === undefined || v === null) return undefined;
  if (Array.isArray(v)) return v[0] !== undefined ? String(v[0]) : undefined;
  return String(v);
}

export class QueryBuilder {
  readonly params: ParsedQueryParams;

  private conditions: string[] = [];
  private values: unknown[] = [];
  private paramIndex = 1;
  private options: Required<
    Pick<
      QueryBuilderOptions,
      "defaultSortBy" | "defaultSortDir" | "allowedSortFields"
    >
  > &
    QueryBuilderOptions;

  private constructor(params: ParsedQueryParams, options: QueryBuilderOptions = {}) {
    this.params = params;
    this.options = {
      defaultSortBy: options.defaultSortBy ?? "created_at",
      defaultSortDir: options.defaultSortDir ?? "desc",
      allowedSortFields: options.allowedSortFields ?? [],
      ...options,
    };
  }

  /** Parse Express req.query into a QueryBuilder instance. */
  static fromRequest(req: Request, options: QueryBuilderOptions = {}): QueryBuilder {
    const q = req.query;
    const defaultPage = options.defaultPage ?? 1;
    const defaultLimit = options.defaultLimit ?? 20;
    const maxLimit = options.maxLimit ?? 100;

    let page = Number(getQueryValue(q, "page") ?? defaultPage);
    let limit = Number(getQueryValue(q, "limit") ?? defaultLimit);
    if (!Number.isFinite(page) || page < 1) page = defaultPage;
    if (!Number.isFinite(limit) || limit < 1) limit = defaultLimit;
    if (limit > maxLimit) limit = maxLimit;

    const search = (getQueryValue(q, "search") ?? "").trim();

    let sortBy = (getQueryValue(q, "sort_by") ?? getQueryValue(q, "sortBy") ?? options.defaultSortBy ?? "created_at").trim();
    const allowed = options.allowedSortFields ?? [];
    if (allowed.length > 0 && !allowed.includes(sortBy)) {
      sortBy = options.defaultSortBy ?? "created_at";
    }

    let sortDirRaw = (getQueryValue(q, "sort_dir") ?? getQueryValue(q, "sortDir") ?? options.defaultSortDir ?? "desc").toLowerCase();
    const sortDir: SortDir = sortDirRaw === "asc" ? "asc" : "desc";

    const reserved = new Set<string>([
      ...Array.from(ALWAYS_RESERVED),
      ...(options.reservedParams ?? []),
    ]);

    const filters: Record<string, string | number | boolean> = {};
    for (const [key, raw] of Object.entries(q)) {
      if (reserved.has(key)) continue;
      if (raw === undefined || raw === null) continue;
      const value = Array.isArray(raw) ? raw[0] : raw;
      if (value === undefined || value === "") continue;
      filters[key] = parseScalar(String(value));
    }

    let minPrice: number | undefined;
    let maxPrice: number | undefined;
    const minP = getQueryValue(q, "min_price");
    const maxP = getQueryValue(q, "max_price");
    if (minP !== undefined && minP !== "") {
      const n = Number(minP);
      if (Number.isFinite(n)) minPrice = n;
    }
    if (maxP !== undefined && maxP !== "") {
      const n = Number(maxP);
      if (Number.isFinite(n)) maxPrice = n;
    }

    const fromDate = getQueryValue(q, "from_date") || undefined;
    const toDate = getQueryValue(q, "to_date") || undefined;
    const lang = getQueryValue(q, "lang") || undefined;

    return new QueryBuilder(
      {
        page,
        limit,
        search,
        sortBy,
        sortDir,
        filters,
        minPrice,
        maxPrice,
        fromDate,
        toDate,
        lang,
      },
      options,
    );
  }

  /** Create from an already-parsed plain object (e.g. after Zod). */
  static fromParams(
    partial: Partial<ParsedQueryParams> & { page?: number; limit?: number },
    options: QueryBuilderOptions = {},
  ): QueryBuilder {
    const defaultPage = options.defaultPage ?? 1;
    const defaultLimit = options.defaultLimit ?? 20;
    const maxLimit = options.maxLimit ?? 100;

    let page = partial.page ?? defaultPage;
    let limit = partial.limit ?? defaultLimit;
    if (page < 1) page = defaultPage;
    if (limit < 1) limit = defaultLimit;
    if (limit > maxLimit) limit = maxLimit;

    let sortBy = partial.sortBy ?? options.defaultSortBy ?? "created_at";
    const allowed = options.allowedSortFields ?? [];
    if (allowed.length > 0 && !allowed.includes(sortBy)) {
      sortBy = options.defaultSortBy ?? "created_at";
    }

    return new QueryBuilder(
      {
        page,
        limit,
        search: partial.search ?? "",
        sortBy,
        sortDir: partial.sortDir === "asc" ? "asc" : "desc",
        filters: partial.filters ?? {},
        minPrice: partial.minPrice,
        maxPrice: partial.maxPrice,
        fromDate: partial.fromDate,
        toDate: partial.toDate,
        lang: partial.lang,
      },
      options,
    );
  }

  /** Next positional parameter placeholder, e.g. $3 */
  private nextParam(value: unknown): string {
    this.values.push(value);
    return `$${this.paramIndex++}`;
  }

  /** Raw custom WHERE fragment. Use `?` placeholders; they become $N in order. */
  where(sqlFragment: string, ...params: unknown[]): this {
    let fragment = sqlFragment;
    for (const p of params) {
      const placeholder = this.nextParam(p);
      // replace first ? only
      fragment = fragment.replace("?", placeholder);
    }
    this.conditions.push(`(${fragment})`);
    return this;
  }

  /** column = value (skips if value is undefined/null/""). */
  exact(column: string, value: unknown): this {
    if (value === undefined || value === null || value === "") return this;
    const ph = this.nextParam(value);
    this.conditions.push(`${column} = ${ph}`);
    return this;
  }

  /** LOWER(column) = LOWER(value) */
  exactILike(column: string, value: unknown): this {
    if (value === undefined || value === null || value === "") return this;
    const ph = this.nextParam(value);
    this.conditions.push(`LOWER(${column}) = LOWER(${ph})`);
    return this;
  }

  /** column ILIKE %value% */
  contains(column: string, value: unknown): this {
    if (value === undefined || value === null || value === "") return this;
    const ph = this.nextParam(`%${value}%`);
    this.conditions.push(`${column} ILIKE ${ph}`);
    return this;
  }

  /**
   * Full-text style OR search across plain columns and optional JSONB columns.
   * JSONB: (field ->> lang) ILIKE %search%  OR  field::text ILIKE %search%
   */
  search(
    plainFields: string[],
    opts?: {
      jsonbFields?: string[];
      /** When set, search JSONB via ->> lang; otherwise cast ::text */
      lang?: string;
      joinedPlainFields?: string[];
      joinedJsonbFields?: string[];
    },
  ): this {
    const term = this.params.search;
    if (!term) return this;

    const parts: string[] = [];
    const likePh = this.nextParam(`%${term}%`);

    for (const field of plainFields) {
      parts.push(`${field} ILIKE ${likePh}`);
    }
    for (const field of opts?.joinedPlainFields ?? []) {
      parts.push(`${field} ILIKE ${likePh}`);
    }

    const lang = opts?.lang ?? this.params.lang;
    for (const field of opts?.jsonbFields ?? []) {
      if (lang) {
        const langPh = this.nextParam(lang);
        // reuse same like pattern — need another placeholder for the same value
        const likePh2 = this.nextParam(`%${term}%`);
        parts.push(`(${field} ->> ${langPh}) ILIKE ${likePh2}`);
      } else {
        parts.push(`${field}::text ILIKE ${likePh}`);
      }
    }
    for (const field of opts?.joinedJsonbFields ?? []) {
      if (lang) {
        const langPh = this.nextParam(lang);
        const likePh2 = this.nextParam(`%${term}%`);
        parts.push(`(${field} ->> ${langPh}) ILIKE ${likePh2}`);
      } else {
        parts.push(`${field}::text ILIKE ${likePh}`);
      }
    }

    if (parts.length > 0) {
      this.conditions.push(`(${parts.join(" OR ")})`);
    }
    return this;
  }

  /** price >= min AND price <= max (skips undefined). */
  priceRange(column: string, min?: number, max?: number): this {
    const lo = min ?? this.params.minPrice;
    const hi = max ?? this.params.maxPrice;
    if (lo !== undefined && lo !== null) {
      const ph = this.nextParam(lo);
      this.conditions.push(`${column} >= ${ph}`);
    }
    if (hi !== undefined && hi !== null) {
      const ph = this.nextParam(hi);
      this.conditions.push(`${column} <= ${ph}`);
    }
    return this;
  }

  /** column >= fromDate AND column <= toDate */
  dateRange(column: string, from?: string, to?: string): this {
    const fromD = from ?? this.params.fromDate;
    const toD = to ?? this.params.toDate;
    if (fromD) {
      const ph = this.nextParam(fromD);
      this.conditions.push(`${column} >= ${ph}`);
    }
    if (toD) {
      const ph = this.nextParam(toD);
      this.conditions.push(`${column} <= ${ph}`);
    }
    return this;
  }

  /**
   * Apply dynamic filters from query string.
   * `map`: queryKey -> sqlColumn. Only mapped keys are applied (whitelist).
   * If map is omitted, uses filters keys as column names (prefix optional) — less safe.
   */
  applyDynamicFilters(opts?: {
    /** query param name -> SQL column */
    map?: Record<string, string>;
    columnPrefix?: string;
    /** treat these filter keys with LOWER() equality */
    caseInsensitive?: string[];
  }): this {
    const map = opts?.map;
    const prefix = opts?.columnPrefix ?? "";
    const ci = new Set(opts?.caseInsensitive ?? []);

    for (const [key, value] of Object.entries(this.params.filters)) {
      const column = map ? map[key] : `${prefix}${key}`;
      if (!column) continue;
      if (ci.has(key) || ci.has(column)) {
        this.exactILike(column, value);
      } else {
        this.exact(column, value);
      }
    }
    return this;
  }

  /** Build WHERE / ORDER / LIMIT clauses + bound values. */
  build(): {
    where: string;
    values: unknown[];
    orderClause: string;
    limitClause: string;
    /** Convenience: page, limit, offset */
    pagination: { page: number; limit: number; offset: number };
    /** All values including limit/offset (for a single query that ends with LIMIT/OFFSET). */
    valuesWithPagination: unknown[];
  } {
    const where =
      this.conditions.length > 0 ? `WHERE ${this.conditions.join(" AND ")}` : "";

    const sortBy = this.params.sortBy;
    // only allow simple identifiers / dotted identifiers
    const safeSort =
      /^[a-zA-Z_][a-zA-Z0-9_]*(\.[a-zA-Z_][a-zA-Z0-9_]*)?$/.test(sortBy)
        ? sortBy
        : this.options.defaultSortBy;

    const orderClause = `ORDER BY ${safeSort} ${this.params.sortDir.toUpperCase()}`;

    const offset = (this.params.page - 1) * this.params.limit;
    const limitPh = this.nextParam(this.params.limit);
    const offsetPh = this.nextParam(offset);
    const limitClause = `LIMIT ${limitPh} OFFSET ${offsetPh}`;

    // valuesWithPagination already includes limit/offset because nextParam was called
    return {
      where,
      // values WITHOUT limit/offset (for COUNT query)
      values: this.values.slice(0, -2),
      orderClause,
      limitClause,
      pagination: {
        page: this.params.page,
        limit: this.params.limit,
        offset,
      },
      valuesWithPagination: this.values,
    };
  }

  /** Current bound values (without forcing pagination). Useful mid-build. */
  getValues(): unknown[] {
    return [...this.values];
  }

  getConditions(): string[] {
    return [...this.conditions];
  }
}

/**
 * Standard list response helper.
 */
export function listResponse<T>(
  items: T[],
  total: number,
  page: number,
  limit: number,
) {
  return {
    items,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 0,
    },
  };
}
