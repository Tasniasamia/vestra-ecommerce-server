import { query } from "../../config/db";

const ALLOWED_MODULES = [
  "products",
  "categories",
  "looks",
  "orders",
  "payment_methods",
  "pages",
  "site_settings",
  "faqs",
  "contacts",
  "hrm",
  "hrm_dashboard",
  "hrm_employees",
  "hrm_schedules",
  "hrm_attendance",
  "hrm_leave",
  "hrm_shift_exchange",
  "hrm_payroll",
  "hrm_payments",
  "hrm_performance",
  "hrm_activity",
  "salesman",
]
  .map((m) => `'${m}'`)
  .join(", ");

export const HrmSchema = {
  async ensureTables(): Promise<void> {
    await query(`
      -- ------------------------------------------------------------------
      -- Extend the existing employees scaffold (preserve any existing rows)
      -- ------------------------------------------------------------------
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS manager_id UUID REFERENCES employees(id) ON DELETE SET NULL;
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS employment_type VARCHAR(30) NOT NULL DEFAULT 'full_time';
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS work_location VARCHAR(160);
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS present_address TEXT;
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS termination_date DATE;
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS updated_by UUID REFERENCES users(id) ON DELETE SET NULL;
      -- Per-employee work configuration: assigned shift, weekly working days and
      -- optional per-employee overrides of the shift start/end/break.
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS assigned_shift_id UUID;
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS working_days INTEGER[];
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS weekend_days INTEGER[];
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS schedule_start_time TIME;
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS schedule_end_time TIME;
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS schedule_break_minutes INTEGER;
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS schedule_crosses_midnight BOOLEAN;
      -- Explicit opt-in for per-employee custom schedule times. Custom times,
      -- break and crosses-midnight are only stored/applied when this is TRUE.
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS schedule_custom_enabled BOOLEAN NOT NULL DEFAULT FALSE;

      -- Backfill the opt-in flag for employees that already had custom values
      -- stored before the flag existed, then normalise disabled rows so stale
      -- custom values can never be applied.
      UPDATE employees SET schedule_custom_enabled = TRUE
       WHERE schedule_custom_enabled = FALSE
         AND (schedule_start_time IS NOT NULL
              OR schedule_end_time IS NOT NULL
              OR schedule_break_minutes IS NOT NULL
              OR schedule_crosses_midnight IS NOT NULL);
      UPDATE employees
         SET schedule_start_time = NULL,
             schedule_end_time = NULL,
             schedule_break_minutes = NULL,
             schedule_crosses_midnight = NULL
       WHERE schedule_custom_enabled = FALSE
         AND (schedule_start_time IS NOT NULL
              OR schedule_end_time IS NOT NULL
              OR schedule_break_minutes IS NOT NULL
              OR schedule_crosses_midnight IS NOT NULL);

      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'employees_schedule_break_nonnegative' AND conrelid = 'employees'::regclass
        ) THEN
          ALTER TABLE employees
            ADD CONSTRAINT employees_schedule_break_nonnegative
            CHECK (schedule_break_minutes IS NULL OR (schedule_break_minutes >= 0 AND schedule_break_minutes <= 720)) NOT VALID;
        END IF;
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'employees_working_days_valid' AND conrelid = 'employees'::regclass
        ) THEN
          ALTER TABLE employees
            ADD CONSTRAINT employees_working_days_valid
            CHECK (working_days IS NULL OR (array_length(working_days, 1) BETWEEN 1 AND 7 AND working_days <@ ARRAY[0,1,2,3,4,5,6])) NOT VALID;
        END IF;
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'employees_weekend_days_valid' AND conrelid = 'employees'::regclass
        ) THEN
          ALTER TABLE employees
            ADD CONSTRAINT employees_weekend_days_valid
            CHECK (weekend_days IS NULL OR (cardinality(weekend_days) BETWEEN 1 AND 2 AND weekend_days <@ ARRAY[0,1,2,3,4,5,6])) NOT VALID;
        END IF;
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'employees_weekend_working_disjoint' AND conrelid = 'employees'::regclass
        ) THEN
          ALTER TABLE employees
            ADD CONSTRAINT employees_weekend_working_disjoint
            CHECK (weekend_days IS NULL OR working_days IS NULL OR NOT (weekend_days && working_days)) NOT VALID;
        END IF;
      END $$;

      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'employees_user_id_fkey'
            AND conrelid = 'employees'::regclass
            AND confdeltype = 'c'
        ) THEN
          ALTER TABLE employees DROP CONSTRAINT employees_user_id_fkey;
          ALTER TABLE employees
            ADD CONSTRAINT employees_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT;
        END IF;
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'employees_salary_nonnegative' AND conrelid = 'employees'::regclass
        ) THEN
          ALTER TABLE employees
            ADD CONSTRAINT employees_salary_nonnegative CHECK (salary IS NULL OR salary >= 0) NOT VALID;
        END IF;
      END $$;

      CREATE INDEX IF NOT EXISTS idx_employees_status ON employees(status);
      CREATE INDEX IF NOT EXISTS idx_employees_department ON employees(department);
      CREATE INDEX IF NOT EXISTS idx_employees_manager ON employees(manager_id);

      -- ------------------------------------------------------------------
      -- Department directory (CRUD managed; employee.department stores name)
      -- ------------------------------------------------------------------
      CREATE TABLE IF NOT EXISTS departments (
        id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name         VARCHAR(120) NOT NULL UNIQUE,
        description  TEXT,
        is_active    BOOLEAN NOT NULL DEFAULT TRUE,
        created_by   UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_departments_active ON departments(is_active);
      INSERT INTO departments (name)
      SELECT DISTINCT TRIM(department)
      FROM employees
      WHERE department IS NOT NULL AND TRIM(department) <> ''
      ON CONFLICT (name) DO NOTHING;

      -- ------------------------------------------------------------------
      -- Extend employee_permissions with granular HRM module keys
      -- ------------------------------------------------------------------
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'employee_permissions_module_key_check'
            AND conrelid = 'employee_permissions'::regclass
            AND pg_get_constraintdef(oid) LIKE '%salesman%'
        ) THEN
          ALTER TABLE employee_permissions DROP CONSTRAINT IF EXISTS employee_permissions_module_key_check;
          ALTER TABLE employee_permissions
            ADD CONSTRAINT employee_permissions_module_key_check CHECK (module_key IN (${ALLOWED_MODULES}));
        END IF;
      END $$;

      -- ------------------------------------------------------------------
      -- Compensation history
      -- ------------------------------------------------------------------
      CREATE TABLE IF NOT EXISTS employee_salary_revisions (
        id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        employee_id           UUID NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
        effective_from        DATE NOT NULL,
        basic_salary          NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (basic_salary >= 0),
        house_rent_allowance  NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (house_rent_allowance >= 0),
        medical_allowance     NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (medical_allowance >= 0),
        transport_allowance   NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (transport_allowance >= 0),
        other_allowances      NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (other_allowances >= 0),
        currency              VARCHAR(3) NOT NULL DEFAULT 'BDT',
        change_type           VARCHAR(24) NOT NULL DEFAULT 'adjustment'
                              CHECK (change_type IN ('initial','increment','decrement','promotion','adjustment','correction')),
        designation           VARCHAR(120),
        department            VARCHAR(120),
        reason                TEXT,
        created_by            UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE employee_salary_revisions ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
      DO $$
      DECLARE
        c record;
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid = 'employee_salary_revisions'::regclass AND contype = 'c'
            AND pg_get_constraintdef(oid) LIKE '%change_type%'
            AND pg_get_constraintdef(oid) LIKE '%decrement%'
        ) THEN
          FOR c IN
            SELECT conname FROM pg_constraint
            WHERE conrelid = 'employee_salary_revisions'::regclass AND contype = 'c'
              AND pg_get_constraintdef(oid) LIKE '%change_type%'
          LOOP
            EXECUTE format('ALTER TABLE employee_salary_revisions DROP CONSTRAINT %I', c.conname);
          END LOOP;
          ALTER TABLE employee_salary_revisions
            ADD CONSTRAINT employee_salary_revisions_change_type_check
            CHECK (change_type IN ('initial','increment','decrement','promotion','adjustment','correction'));
        END IF;
      END $$;
      CREATE INDEX IF NOT EXISTS idx_salary_revisions_employee
        ON employee_salary_revisions(employee_id, effective_from DESC, created_at DESC);

      -- ------------------------------------------------------------------
      -- Shifts, schedules, attendance, holidays
      -- ------------------------------------------------------------------
      CREATE TABLE IF NOT EXISTS shifts (
        id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name                  VARCHAR(100) NOT NULL,
        start_time            TIME NOT NULL,
        end_time              TIME NOT NULL,
        crosses_midnight      BOOLEAN NOT NULL DEFAULT FALSE,
        break_minutes         INTEGER NOT NULL DEFAULT 0 CHECK (break_minutes >= 0),
        grace_late_minutes    INTEGER NOT NULL DEFAULT 5 CHECK (grace_late_minutes >= 0),
        grace_early_minutes   INTEGER NOT NULL DEFAULT 5 CHECK (grace_early_minutes >= 0),
        is_active             BOOLEAN NOT NULL DEFAULT TRUE,
        created_by            UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'employees_assigned_shift_fkey' AND conrelid = 'employees'::regclass
        ) THEN
          ALTER TABLE employees
            ADD CONSTRAINT employees_assigned_shift_fkey
            FOREIGN KEY (assigned_shift_id) REFERENCES shifts(id) ON DELETE SET NULL;
        END IF;
      END $$;
      CREATE INDEX IF NOT EXISTS idx_employees_assigned_shift ON employees(assigned_shift_id);

      CREATE TABLE IF NOT EXISTS employee_schedules (
        id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        employee_id      UUID NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
        shift_id         UUID NOT NULL REFERENCES shifts(id) ON DELETE RESTRICT,
        work_date        DATE NOT NULL,
        scheduled_start  TIMESTAMPTZ NOT NULL,
        scheduled_end    TIMESTAMPTZ NOT NULL,
        status           VARCHAR(20) NOT NULL DEFAULT 'assigned'
                         CHECK (status IN ('assigned','worked','attempt','absent','completed','cancelled','swapped')),
        source_schedule_id UUID REFERENCES employee_schedules(id) ON DELETE SET NULL,
        shift_exchange_request_id UUID,
        break_minutes    INTEGER,
        crosses_midnight BOOLEAN,
        created_by       UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CHECK (scheduled_end > scheduled_start)
      );
      DO $$
      DECLARE
        c record;
      BEGIN
        -- Schedule statuses in the new workflow:
        --   assigned -> active confirmed exchange assignment awaiting completion
        --   worked   -> employee clocked out at/after the required end time
        --   attempt  -> employee clocked out before the required end time
        --   absent   -> no attendance recorded for a completed expected workday
        -- Legacy completed/cancelled/swapped values are preserved for history.
        FOR c IN
          SELECT conname FROM pg_constraint
          WHERE conrelid = 'employee_schedules'::regclass AND contype = 'c'
            AND pg_get_constraintdef(oid) LIKE '%status%'
        LOOP
          EXECUTE format('ALTER TABLE employee_schedules DROP CONSTRAINT %I', c.conname);
        END LOOP;
        DROP INDEX IF EXISTS uq_employee_schedules_active_date;
        ALTER TABLE employee_schedules ALTER COLUMN status SET DEFAULT 'assigned';
        UPDATE employee_schedules SET status = 'assigned' WHERE status = 'scheduled';
        ALTER TABLE employee_schedules
          ADD CONSTRAINT employee_schedules_status_check
          CHECK (status IN ('assigned','worked','attempt','absent','completed','cancelled','swapped'));
        CREATE UNIQUE INDEX IF NOT EXISTS uq_employee_schedules_record_date
          ON employee_schedules(employee_id, work_date)
          WHERE status IN ('assigned','worked','attempt','absent');
      END $$;
      -- Custom-schedule employees have no assigned shift template, so the
      -- roster row stores effective timings with a NULL shift_id.
      ALTER TABLE employee_schedules ALTER COLUMN shift_id DROP NOT NULL;
      ALTER TABLE employee_schedules ADD COLUMN IF NOT EXISTS shift_exchange_request_id UUID;
      ALTER TABLE employee_schedules ADD COLUMN IF NOT EXISTS break_minutes INTEGER;
      ALTER TABLE employee_schedules ADD COLUMN IF NOT EXISTS crosses_midnight BOOLEAN;
      CREATE INDEX IF NOT EXISTS idx_schedules_date ON employee_schedules(work_date);
      CREATE INDEX IF NOT EXISTS idx_schedules_employee_date ON employee_schedules(employee_id, work_date DESC);
      CREATE INDEX IF NOT EXISTS idx_schedules_shift ON employee_schedules(shift_id);
      CREATE INDEX IF NOT EXISTS idx_schedules_shift_exchange ON employee_schedules(shift_exchange_request_id);

      CREATE TABLE IF NOT EXISTS attendance_records (
        id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        employee_id        UUID NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
        schedule_id        UUID REFERENCES employee_schedules(id) ON DELETE SET NULL,
        work_date          DATE NOT NULL,
        clock_in_at        TIMESTAMPTZ NOT NULL,
        clock_out_at       TIMESTAMPTZ,
        status             VARCHAR(24) NOT NULL DEFAULT 'present'
                           CHECK (status IN ('present','late','early_leave','late_and_early','half_day','absent')),
        late_minutes       INTEGER NOT NULL DEFAULT 0 CHECK (late_minutes >= 0),
        early_leave_minutes INTEGER NOT NULL DEFAULT 0 CHECK (early_leave_minutes >= 0),
        overtime_minutes   INTEGER NOT NULL DEFAULT 0 CHECK (overtime_minutes >= 0),
        worked_minutes     INTEGER NOT NULL DEFAULT 0 CHECK (worked_minutes >= 0),
        source             VARCHAR(16) NOT NULL DEFAULT 'self' CHECK (source IN ('self','admin')),
        note               TEXT,
        created_by         UUID REFERENCES users(id) ON DELETE SET NULL,
        updated_by         UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (employee_id, work_date),
        CHECK (clock_out_at IS NULL OR clock_out_at > clock_in_at)
      );
      ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS late_seconds INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS worked_seconds INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS early_leave_seconds INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS overtime_seconds INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS auto_clocked_out BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS auto_clocked_out_at TIMESTAMPTZ;
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'attendance_records_auto_clock_out_check' AND conrelid = 'attendance_records'::regclass
        ) THEN
          ALTER TABLE attendance_records
            ADD CONSTRAINT attendance_records_auto_clock_out_check
            CHECK (auto_clocked_out = FALSE OR clock_out_at IS NOT NULL) NOT VALID;
        END IF;
      END $$;
      CREATE INDEX IF NOT EXISTS idx_attendance_open_clock_ins
        ON attendance_records(employee_id, work_date) WHERE clock_out_at IS NULL;
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'attendance_records_seconds_nonnegative' AND conrelid = 'attendance_records'::regclass
        ) THEN
          ALTER TABLE attendance_records
            ADD CONSTRAINT attendance_records_seconds_nonnegative
            CHECK (late_seconds >= 0 AND worked_seconds >= 0 AND early_leave_seconds >= 0 AND overtime_seconds >= 0) NOT VALID;
        END IF;
      END $$;
      CREATE INDEX IF NOT EXISTS idx_attendance_employee_date
        ON attendance_records(employee_id, work_date DESC);
      CREATE INDEX IF NOT EXISTS idx_attendance_date ON attendance_records(work_date DESC);

      -- Tracks each completed calendar date processed by the post-day schedule
      -- job so failed runs are retried and completed dates are never duplicated.
      CREATE TABLE IF NOT EXISTS hrm_daily_schedule_runs (
        work_date           DATE PRIMARY KEY,
        status              VARCHAR(16) NOT NULL DEFAULT 'processing'
                            CHECK (status IN ('processing','completed','failed')),
        attempts            INTEGER NOT NULL DEFAULT 0,
        employees_processed INTEGER NOT NULL DEFAULT 0,
        records_created     INTEGER NOT NULL DEFAULT 0,
        records_updated     INTEGER NOT NULL DEFAULT 0,
        attendance_linked   INTEGER NOT NULL DEFAULT 0,
        last_error          TEXT,
        started_at          TIMESTAMPTZ,
        completed_at        TIMESTAMPTZ,
        updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS holidays (
        id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        holiday_date  DATE NOT NULL UNIQUE,
        name          VARCHAR(160) NOT NULL,
        is_paid       BOOLEAN NOT NULL DEFAULT TRUE,
        note          TEXT,
        created_by    UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      -- Special working days override weekly-off days (e.g. a weekend made a workday).
      CREATE TABLE IF NOT EXISTS special_working_days (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        work_date   DATE NOT NULL UNIQUE,
        name        VARCHAR(160) NOT NULL,
        note        TEXT,
        created_by  UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      -- ------------------------------------------------------------------
      -- Leave management
      -- ------------------------------------------------------------------
      CREATE TABLE IF NOT EXISTS leave_types (
        id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        code                  VARCHAR(40) NOT NULL UNIQUE,
        name                  VARCHAR(120) NOT NULL,
        is_paid               BOOLEAN NOT NULL DEFAULT TRUE,
        annual_quota_days     NUMERIC(6,2) NOT NULL DEFAULT 0 CHECK (annual_quota_days >= 0),
        is_active             BOOLEAN NOT NULL DEFAULT TRUE,
        created_by            UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS leave_requests (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        employee_id     UUID NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
        leave_type_id   UUID NOT NULL REFERENCES leave_types(id) ON DELETE RESTRICT,
        start_date      DATE NOT NULL,
        end_date        DATE NOT NULL,
        total_days      NUMERIC(6,2) NOT NULL CHECK (total_days > 0),
        is_partial_day  BOOLEAN NOT NULL DEFAULT FALSE,
        partial_hours   NUMERIC(5,2),
        reason          TEXT NOT NULL,
        attachment_url  TEXT,
        status          VARCHAR(16) NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending','approved','rejected','cancelled')),
        reviewed_by     UUID REFERENCES users(id) ON DELETE SET NULL,
        reviewed_at     TIMESTAMPTZ,
        decision_note   TEXT,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CHECK (end_date >= start_date)
      );
      ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS is_partial_day BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS partial_hours NUMERIC(5,2);
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'leave_requests_partial_hours_check'
            AND conrelid = 'leave_requests'::regclass
        ) THEN
          ALTER TABLE leave_requests
            ADD CONSTRAINT leave_requests_partial_hours_check
            CHECK (
              (is_partial_day = FALSE AND partial_hours IS NULL)
              OR (is_partial_day = TRUE AND partial_hours IS NOT NULL AND partial_hours > 0 AND partial_hours <= 24)
            ) NOT VALID;
        END IF;
      END $$;
      CREATE INDEX IF NOT EXISTS idx_leave_requests_employee
        ON leave_requests(employee_id, start_date DESC);
      CREATE INDEX IF NOT EXISTS idx_leave_requests_status ON leave_requests(status);

      CREATE TABLE IF NOT EXISTS leave_ledger (
        id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        employee_id    UUID NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
        leave_type_id  UUID NOT NULL REFERENCES leave_types(id) ON DELETE RESTRICT,
        leave_year     INTEGER NOT NULL,
        entry_type     VARCHAR(20) NOT NULL
                       CHECK (entry_type IN ('allocation','usage','cancellation','adjustment')),
        days           NUMERIC(6,2) NOT NULL,
        reference_type VARCHAR(32),
        reference_id   UUID,
        note           TEXT,
        created_by     UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_leave_ledger_allocation
        ON leave_ledger(employee_id, leave_type_id, leave_year) WHERE entry_type = 'allocation';
      CREATE UNIQUE INDEX IF NOT EXISTS uq_leave_ledger_reference
        ON leave_ledger(reference_type, reference_id, entry_type) WHERE reference_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_leave_ledger_employee
        ON leave_ledger(employee_id, leave_type_id, leave_year);

      -- ------------------------------------------------------------------
      -- Shift exchanges & one-time tokens
      -- ------------------------------------------------------------------
      CREATE TABLE IF NOT EXISTS shift_exchange_requests (
        id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        requester_employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
        requester_schedule_id UUID REFERENCES employee_schedules(id) ON DELETE SET NULL,
        target_employee_id    UUID NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
        target_schedule_id    UUID REFERENCES employee_schedules(id) ON DELETE SET NULL,
        work_date             DATE,
        requester_shift_id    UUID REFERENCES shifts(id) ON DELETE SET NULL,
        target_shift_id       UUID REFERENCES shifts(id) ON DELETE SET NULL,
        requester_shift_name  VARCHAR(120),
        target_shift_name     VARCHAR(120),
        requester_employment_type VARCHAR(30),
        target_employment_type    VARCHAR(30),
        requester_scheduled_start TIMESTAMPTZ,
        requester_scheduled_end   TIMESTAMPTZ,
        target_scheduled_start    TIMESTAMPTZ,
        target_scheduled_end      TIMESTAMPTZ,
        requester_break_minutes   INTEGER NOT NULL DEFAULT 0,
        target_break_minutes      INTEGER NOT NULL DEFAULT 0,
        requester_crosses_midnight BOOLEAN NOT NULL DEFAULT FALSE,
        target_crosses_midnight    BOOLEAN NOT NULL DEFAULT FALSE,
        status                VARCHAR(24) NOT NULL DEFAULT 'pending_target'
                              CHECK (status IN ('pending_target','pending_approval','approved','rejected','cancelled','expired')),
        requester_note        TEXT,
        target_note           TEXT,
        approver_note         TEXT,
        target_responded_at   TIMESTAMPTZ,
        approver_id           UUID REFERENCES users(id) ON DELETE SET NULL,
        approver_decided_at   TIMESTAMPTZ,
        created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CHECK (requester_employee_id <> target_employee_id),
        CHECK (requester_schedule_id IS NULL OR target_schedule_id IS NULL OR requester_schedule_id <> target_schedule_id)
      );
      ALTER TABLE shift_exchange_requests ADD COLUMN IF NOT EXISTS work_date DATE;
      ALTER TABLE shift_exchange_requests ADD COLUMN IF NOT EXISTS requester_shift_id UUID REFERENCES shifts(id) ON DELETE SET NULL;
      ALTER TABLE shift_exchange_requests ADD COLUMN IF NOT EXISTS target_shift_id UUID REFERENCES shifts(id) ON DELETE SET NULL;
      ALTER TABLE shift_exchange_requests ADD COLUMN IF NOT EXISTS requester_shift_name VARCHAR(120);
      ALTER TABLE shift_exchange_requests ADD COLUMN IF NOT EXISTS target_shift_name VARCHAR(120);
      ALTER TABLE shift_exchange_requests ADD COLUMN IF NOT EXISTS requester_employment_type VARCHAR(30);
      ALTER TABLE shift_exchange_requests ADD COLUMN IF NOT EXISTS target_employment_type VARCHAR(30);
      ALTER TABLE shift_exchange_requests ADD COLUMN IF NOT EXISTS requester_scheduled_start TIMESTAMPTZ;
      ALTER TABLE shift_exchange_requests ADD COLUMN IF NOT EXISTS requester_scheduled_end TIMESTAMPTZ;
      ALTER TABLE shift_exchange_requests ADD COLUMN IF NOT EXISTS target_scheduled_start TIMESTAMPTZ;
      ALTER TABLE shift_exchange_requests ADD COLUMN IF NOT EXISTS target_scheduled_end TIMESTAMPTZ;
      ALTER TABLE shift_exchange_requests ADD COLUMN IF NOT EXISTS requester_break_minutes INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE shift_exchange_requests ADD COLUMN IF NOT EXISTS target_break_minutes INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE shift_exchange_requests ADD COLUMN IF NOT EXISTS requester_crosses_midnight BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE shift_exchange_requests ADD COLUMN IF NOT EXISTS target_crosses_midnight BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE shift_exchange_requests ALTER COLUMN requester_schedule_id DROP NOT NULL;
      ALTER TABLE shift_exchange_requests ALTER COLUMN target_schedule_id DROP NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_shift_exchange_requester
        ON shift_exchange_requests(requester_employee_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_shift_exchange_target
        ON shift_exchange_requests(target_employee_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_shift_exchange_status ON shift_exchange_requests(status);
      CREATE INDEX IF NOT EXISTS idx_shift_exchange_work_date
        ON shift_exchange_requests(work_date, status);

      CREATE TABLE IF NOT EXISTS shift_exchange_tokens (
        id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        request_id        UUID NOT NULL REFERENCES shift_exchange_requests(id) ON DELETE CASCADE,
        recipient_type    VARCHAR(16) NOT NULL CHECK (recipient_type IN ('target','approver')),
        recipient_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        recipient_email   VARCHAR(255) NOT NULL,
        token_hash        CHAR(64) NOT NULL UNIQUE,
        expires_at        TIMESTAMPTZ NOT NULL,
        used_at           TIMESTAMPTZ,
        revoked_at        TIMESTAMPTZ,
        created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_shift_tokens_request
        ON shift_exchange_tokens(request_id, recipient_type);

      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'employee_schedules_shift_exchange_request_fkey'
            AND conrelid = 'employee_schedules'::regclass
        ) THEN
          ALTER TABLE employee_schedules
            ADD CONSTRAINT employee_schedules_shift_exchange_request_fkey
            FOREIGN KEY (shift_exchange_request_id)
            REFERENCES shift_exchange_requests(id) ON DELETE SET NULL;
        END IF;
      END $$;

      -- Migrate legacy manager-approval naming to approver-based flow (no Manager role).
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'shift_exchange_requests' AND column_name = 'manager_note'
        ) AND NOT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'shift_exchange_requests' AND column_name = 'approver_note'
        ) THEN
          ALTER TABLE shift_exchange_requests RENAME COLUMN manager_note TO approver_note;
        END IF;
        IF EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'shift_exchange_requests' AND column_name = 'manager_id'
        ) AND NOT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'shift_exchange_requests' AND column_name = 'approver_id'
        ) THEN
          ALTER TABLE shift_exchange_requests RENAME COLUMN manager_id TO approver_id;
        END IF;
        IF EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'shift_exchange_requests' AND column_name = 'manager_decided_at'
        ) AND NOT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'shift_exchange_requests' AND column_name = 'approver_decided_at'
        ) THEN
          ALTER TABLE shift_exchange_requests RENAME COLUMN manager_decided_at TO approver_decided_at;
        END IF;
      END $$;

      DO $$
      DECLARE
        c record;
      BEGIN
        -- Drop any legacy status/recipient CHECK constraints before migrating values.
        FOR c IN
          SELECT conname FROM pg_constraint
          WHERE conrelid = 'shift_exchange_requests'::regclass AND contype = 'c'
            AND pg_get_constraintdef(oid) LIKE '%pending_manager%'
        LOOP
          EXECUTE format('ALTER TABLE shift_exchange_requests DROP CONSTRAINT %I', c.conname);
        END LOOP;
        FOR c IN
          SELECT conname FROM pg_constraint
          WHERE conrelid = 'shift_exchange_tokens'::regclass AND contype = 'c'
            AND pg_get_constraintdef(oid) LIKE '%manager%'
        LOOP
          EXECUTE format('ALTER TABLE shift_exchange_tokens DROP CONSTRAINT %I', c.conname);
        END LOOP;

        UPDATE shift_exchange_requests SET status = 'pending_approval' WHERE status = 'pending_manager';
        UPDATE shift_exchange_tokens SET recipient_type = 'approver' WHERE recipient_type = 'manager';

        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid = 'shift_exchange_requests'::regclass AND contype = 'c'
            AND pg_get_constraintdef(oid) LIKE '%status%' AND pg_get_constraintdef(oid) LIKE '%pending_approval%'
        ) THEN
          ALTER TABLE shift_exchange_requests
            ADD CONSTRAINT shift_exchange_requests_status_check
            CHECK (status IN ('pending_target','pending_approval','approved','rejected','cancelled','expired'));
        END IF;
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid = 'shift_exchange_tokens'::regclass AND contype = 'c'
            AND pg_get_constraintdef(oid) LIKE '%recipient_type%' AND pg_get_constraintdef(oid) LIKE '%approver%'
        ) THEN
          ALTER TABLE shift_exchange_tokens
            ADD CONSTRAINT shift_exchange_tokens_recipient_type_check
            CHECK (recipient_type IN ('target','approver'));
        END IF;
      END $$;

      -- ------------------------------------------------------------------
      -- Payroll configuration, runs, items, adjustments
      -- ------------------------------------------------------------------
      CREATE TABLE IF NOT EXISTS payroll_policies (
        id                                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        version                           INTEGER NOT NULL UNIQUE,
        effective_from                    DATE NOT NULL,
        currency                          VARCHAR(3) NOT NULL DEFAULT 'BDT',
        late_grace_minutes                INTEGER NOT NULL DEFAULT 5 CHECK (late_grace_minutes >= 0),
        early_leave_grace_minutes         INTEGER NOT NULL DEFAULT 5 CHECK (early_leave_grace_minutes >= 0),
        late_penalty_amount               NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (late_penalty_amount >= 0),
        early_leave_penalty_amount        NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (early_leave_penalty_amount >= 0),
        late_free_occurrences             INTEGER NOT NULL DEFAULT 0 CHECK (late_free_occurrences >= 0),
        absence_penalty_multiplier        NUMERIC(6,2) NOT NULL DEFAULT 1 CHECK (absence_penalty_multiplier >= 0),
        unpaid_leave_penalty_multiplier   NUMERIC(6,2) NOT NULL DEFAULT 1 CHECK (unpaid_leave_penalty_multiplier >= 0),
        overtime_multiplier               NUMERIC(6,2) NOT NULL DEFAULT 1.5 CHECK (overtime_multiplier >= 0),
        weekly_off_days                   INTEGER[] NOT NULL DEFAULT ARRAY[5,6],
        standard_workday_minutes          INTEGER NOT NULL DEFAULT 480 CHECK (standard_workday_minutes > 0),
        net_pay_floor_zero                BOOLEAN NOT NULL DEFAULT TRUE,
        late_deduction_method             VARCHAR(24) NOT NULL DEFAULT 'per_minute',
        notes                             TEXT,
        created_by                        UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at                        TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      ALTER TABLE payroll_policies
        ADD COLUMN IF NOT EXISTS late_deduction_method VARCHAR(24) NOT NULL DEFAULT 'per_minute';

      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'payroll_policies_late_deduction_method_check'
            AND conrelid = 'payroll_policies'::regclass
        ) THEN
          ALTER TABLE payroll_policies
            ADD CONSTRAINT payroll_policies_late_deduction_method_check
            CHECK (late_deduction_method IN ('per_minute','flat_per_occurrence'));
        END IF;
      END $$;

      CREATE TABLE IF NOT EXISTS payroll_runs (
        id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        period_year        INTEGER NOT NULL CHECK (period_year >= 2000 AND period_year <= 2100),
        period_month       INTEGER NOT NULL CHECK (period_month >= 1 AND period_month <= 12),
        period_start       DATE NOT NULL,
        period_end         DATE NOT NULL,
        pay_date           DATE NOT NULL,
        policy_version_id  UUID NOT NULL REFERENCES payroll_policies(id) ON DELETE RESTRICT,
        status             VARCHAR(16) NOT NULL DEFAULT 'draft'
                           CHECK (status IN ('draft','calculated','approved','paid','cancelled')),
        currency           VARCHAR(3) NOT NULL DEFAULT 'BDT',
        total_gross        NUMERIC(14,2) NOT NULL DEFAULT 0,
        total_deductions   NUMERIC(14,2) NOT NULL DEFAULT 0,
        total_net          NUMERIC(14,2) NOT NULL DEFAULT 0,
        notes              TEXT,
        calculated_by      UUID REFERENCES users(id) ON DELETE SET NULL,
        calculated_at      TIMESTAMPTZ,
        approved_by        UUID REFERENCES users(id) ON DELETE SET NULL,
        approved_at        TIMESTAMPTZ,
        paid_at            TIMESTAMPTZ,
        archived_at        TIMESTAMPTZ,
        archived_by        UUID REFERENCES users(id) ON DELETE SET NULL,
        created_by         UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CHECK (period_end >= period_start)
      );
      ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
      ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS archived_by UUID REFERENCES users(id) ON DELETE SET NULL;
      DROP INDEX IF EXISTS uq_payroll_runs_period;
      CREATE UNIQUE INDEX IF NOT EXISTS uq_payroll_runs_period
        ON payroll_runs(period_year, period_month)
        WHERE status <> 'cancelled' AND archived_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_payroll_runs_status ON payroll_runs(status);

      CREATE TABLE IF NOT EXISTS payroll_items (
        id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        payroll_run_id           UUID NOT NULL REFERENCES payroll_runs(id) ON DELETE CASCADE,
        employee_id              UUID NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
        employee_code            VARCHAR(80),
        employee_name            VARCHAR(200) NOT NULL,
        department               VARCHAR(120),
        designation              VARCHAR(120),
        joined_at                DATE,
        salary_revision_id       UUID REFERENCES employee_salary_revisions(id) ON DELETE SET NULL,
        currency                 VARCHAR(3) NOT NULL DEFAULT 'BDT',
        basic_salary             NUMERIC(12,2) NOT NULL DEFAULT 0,
        allowances_total         NUMERIC(12,2) NOT NULL DEFAULT 0,
        gross_salary             NUMERIC(12,2) NOT NULL DEFAULT 0,
        prorated_gross           NUMERIC(12,2) NOT NULL DEFAULT 0,
        standard_workdays        INTEGER NOT NULL DEFAULT 0,
        eligible_workdays        INTEGER NOT NULL DEFAULT 0,
        scheduled_days           INTEGER NOT NULL DEFAULT 0,
        present_days             NUMERIC(6,2) NOT NULL DEFAULT 0,
        paid_leave_days          NUMERIC(6,2) NOT NULL DEFAULT 0,
        unpaid_leave_days        NUMERIC(6,2) NOT NULL DEFAULT 0,
        absent_days              NUMERIC(6,2) NOT NULL DEFAULT 0,
        half_days                NUMERIC(6,2) NOT NULL DEFAULT 0,
        holiday_days             INTEGER NOT NULL DEFAULT 0,
        weekly_off_days          INTEGER NOT NULL DEFAULT 0,
        unpaid_holiday_days      INTEGER NOT NULL DEFAULT 0,
        late_count               INTEGER NOT NULL DEFAULT 0,
        early_leave_count        INTEGER NOT NULL DEFAULT 0,
        total_late_minutes       INTEGER NOT NULL DEFAULT 0,
        total_early_minutes      INTEGER NOT NULL DEFAULT 0,
        overtime_minutes         INTEGER NOT NULL DEFAULT 0,
        overtime_pay             NUMERIC(12,2) NOT NULL DEFAULT 0,
        late_deduction           NUMERIC(12,2) NOT NULL DEFAULT 0,
        early_leave_deduction    NUMERIC(12,2) NOT NULL DEFAULT 0,
        absence_deduction        NUMERIC(12,2) NOT NULL DEFAULT 0,
        unpaid_leave_deduction   NUMERIC(12,2) NOT NULL DEFAULT 0,
        half_day_deduction       NUMERIC(12,2) NOT NULL DEFAULT 0,
        unpaid_holiday_deduction NUMERIC(12,2) NOT NULL DEFAULT 0,
        adjustments_addition     NUMERIC(12,2) NOT NULL DEFAULT 0,
        adjustments_deduction    NUMERIC(12,2) NOT NULL DEFAULT 0,
        total_deductions         NUMERIC(12,2) NOT NULL DEFAULT 0,
        net_pay                  NUMERIC(12,2) NOT NULL DEFAULT 0,
        calculation_breakdown    JSONB NOT NULL DEFAULT '{}'::jsonb,
        status                   VARCHAR(16) NOT NULL DEFAULT 'draft'
                                 CHECK (status IN ('draft','approved','paid','on_hold')),
        created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (payroll_run_id, employee_id)
      );
      CREATE INDEX IF NOT EXISTS idx_payroll_items_run ON payroll_items(payroll_run_id);
      CREATE INDEX IF NOT EXISTS idx_payroll_items_employee ON payroll_items(employee_id);

      CREATE TABLE IF NOT EXISTS payroll_adjustments (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        payroll_run_id  UUID NOT NULL REFERENCES payroll_runs(id) ON DELETE CASCADE,
        employee_id     UUID NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
        kind            VARCHAR(12) NOT NULL CHECK (kind IN ('addition','deduction')),
        label           VARCHAR(160) NOT NULL,
        amount          NUMERIC(12,2) NOT NULL CHECK (amount > 0),
        reason          TEXT,
        idempotency_key VARCHAR(120),
        authorized_by   UUID REFERENCES users(id) ON DELETE SET NULL,
        created_by      UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_payroll_adjustments_key
        ON payroll_adjustments(idempotency_key) WHERE idempotency_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_payroll_adjustments_run_employee
        ON payroll_adjustments(payroll_run_id, employee_id);

      -- ------------------------------------------------------------------
      -- Provider-independent payroll payouts & ledger
      -- ------------------------------------------------------------------
      CREATE TABLE IF NOT EXISTS payroll_payouts (
        id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        payroll_item_id    UUID NOT NULL REFERENCES payroll_items(id) ON DELETE RESTRICT,
        payroll_run_id     UUID NOT NULL REFERENCES payroll_runs(id) ON DELETE RESTRICT,
        employee_id        UUID NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
        amount             NUMERIC(12,2) NOT NULL CHECK (amount > 0),
        currency           VARCHAR(3) NOT NULL DEFAULT 'BDT',
        provider           VARCHAR(32) NOT NULL DEFAULT 'cash',
        status             VARCHAR(16) NOT NULL DEFAULT 'pending'
                           CHECK (status IN ('pending','paid','failed','cancelled')),
        idempotency_key    VARCHAR(120) NOT NULL UNIQUE,
        provider_reference VARCHAR(160),
        payment_method     VARCHAR(40),
        destination_masked VARCHAR(100),
        note               TEXT,
        requested_by       UUID REFERENCES users(id) ON DELETE SET NULL,
        approved_by        UUID REFERENCES users(id) ON DELETE SET NULL,
        paid_at            TIMESTAMPTZ,
        created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE payroll_payouts ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
      ALTER TABLE payroll_payouts ADD COLUMN IF NOT EXISTS archived_by UUID REFERENCES users(id) ON DELETE SET NULL;
      -- Stripe Checkout / Cash confirmation workflow columns.
      ALTER TABLE payroll_payouts ADD COLUMN IF NOT EXISTS stripe_checkout_session_id VARCHAR(255);
      ALTER TABLE payroll_payouts ADD COLUMN IF NOT EXISTS stripe_payment_intent_id VARCHAR(255);
      ALTER TABLE payroll_payouts ADD COLUMN IF NOT EXISTS stripe_payment_status VARCHAR(60);
      ALTER TABLE payroll_payouts ADD COLUMN IF NOT EXISTS stripe_checkout_url TEXT;
      ALTER TABLE payroll_payouts ADD COLUMN IF NOT EXISTS transaction_reference VARCHAR(160);
      ALTER TABLE payroll_payouts ADD COLUMN IF NOT EXISTS payment_status VARCHAR(40) NOT NULL DEFAULT 'pending';
      ALTER TABLE payroll_payouts ADD COLUMN IF NOT EXISTS failure_reason TEXT;
      ALTER TABLE payroll_payouts ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ;
      ALTER TABLE payroll_payouts ADD COLUMN IF NOT EXISTS confirmed_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE payroll_payouts ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
      ALTER TABLE payroll_payouts ALTER COLUMN provider SET DEFAULT 'cash';
      -- Payouts support exactly two methods: Stripe Checkout and Cash
      -- (employee-confirmed). Normalise any legacy provider values before
      -- replacing provider check constraints so historical rows stay readable.
      UPDATE payroll_payouts
         SET provider = 'cash'
       WHERE provider NOT IN ('stripe', 'cash');
      DO $$
      DECLARE
        c record;
      BEGIN
        -- Drop every existing provider check constraint (including legacy
        -- provider IN ('manual','stripe') definitions).
        FOR c IN
          SELECT conname FROM pg_constraint
          WHERE conrelid = 'payroll_payouts'::regclass AND contype = 'c'
            AND pg_get_constraintdef(oid) LIKE '%provider%'
        LOOP
          EXECUTE format('ALTER TABLE payroll_payouts DROP CONSTRAINT %I', c.conname);
        END LOOP;
        ALTER TABLE payroll_payouts
          ADD CONSTRAINT payroll_payouts_provider_check
          CHECK (provider IN ('stripe', 'cash'));
      END $$;
      CREATE UNIQUE INDEX IF NOT EXISTS uq_payroll_payouts_reference
        ON payroll_payouts(provider_reference) WHERE provider_reference IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS uq_payroll_payouts_transaction_reference
        ON payroll_payouts(transaction_reference) WHERE transaction_reference IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS uq_payroll_payouts_stripe_session
        ON payroll_payouts(stripe_checkout_session_id) WHERE stripe_checkout_session_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS uq_payroll_payouts_active_item
        ON payroll_payouts(payroll_item_id) WHERE status IN ('pending','paid');
      CREATE INDEX IF NOT EXISTS idx_payroll_payouts_run ON payroll_payouts(payroll_run_id);
      CREATE INDEX IF NOT EXISTS idx_payroll_payouts_employee ON payroll_payouts(employee_id);

      -- Secure, expiring, single-use tokens for Cash payout employee confirmation.
      -- Only the SHA-256 hash is stored; the raw token exists only in the emailed link.
      CREATE TABLE IF NOT EXISTS payout_confirmation_tokens (
        id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        payout_id    UUID NOT NULL REFERENCES payroll_payouts(id) ON DELETE CASCADE,
        employee_id  UUID NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
        user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        email        VARCHAR(255) NOT NULL,
        token_hash   CHAR(64) NOT NULL UNIQUE,
        expires_at   TIMESTAMPTZ NOT NULL,
        used_at      TIMESTAMPTZ,
        confirmed_at TIMESTAMPTZ,
        cancelled_at TIMESTAMPTZ,
        revoked_at   TIMESTAMPTZ,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_payout_confirmation_active_token
        ON payout_confirmation_tokens(payout_id)
        WHERE revoked_at IS NULL AND used_at IS NULL AND cancelled_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_payout_confirmation_tokens_payout
        ON payout_confirmation_tokens(payout_id);

      CREATE TABLE IF NOT EXISTS payout_ledger_entries (
        id             BIGSERIAL PRIMARY KEY,
        entry_group    UUID NOT NULL,
        payout_id      UUID NOT NULL REFERENCES payroll_payouts(id) ON DELETE RESTRICT,
        account        VARCHAR(40) NOT NULL CHECK (account IN ('payroll_expense','salary_payable','cash_bank')),
        direction      CHAR(1) NOT NULL CHECK (direction IN ('D','C')),
        amount         NUMERIC(12,2) NOT NULL CHECK (amount > 0),
        currency       VARCHAR(3) NOT NULL DEFAULT 'BDT',
        memo           TEXT,
        created_by     UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_payout_ledger_payout ON payout_ledger_entries(payout_id);

      -- ------------------------------------------------------------------
      -- Audit / activity + in-app notifications
      -- ------------------------------------------------------------------
      CREATE TABLE IF NOT EXISTS hrm_audit_logs (
        id                BIGSERIAL PRIMARY KEY,
        actor_user_id     UUID REFERENCES users(id) ON DELETE SET NULL,
        actor_employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
        actor_name        VARCHAR(200),
        actor_email       VARCHAR(255),
        action            VARCHAR(100) NOT NULL,
        entity_type       VARCHAR(60) NOT NULL,
        entity_id         VARCHAR(120),
        old_values        JSONB,
        new_values        JSONB,
        metadata          JSONB,
        ip_address        VARCHAR(80),
        user_agent        TEXT,
        created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_hrm_audit_entity ON hrm_audit_logs(entity_type, entity_id);
      CREATE INDEX IF NOT EXISTS idx_hrm_audit_actor ON hrm_audit_logs(actor_user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_hrm_audit_employee ON hrm_audit_logs(actor_employee_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_hrm_audit_created ON hrm_audit_logs(created_at DESC);

      CREATE TABLE IF NOT EXISTS notifications (
        id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        type       VARCHAR(60) NOT NULL,
        title      VARCHAR(200) NOT NULL,
        body       TEXT NOT NULL,
        link       VARCHAR(300),
        read_at    TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at DESC);

      -- ------------------------------------------------------------------
      -- Configurable performance scoring (singleton row id = 1)
      -- ------------------------------------------------------------------
      CREATE TABLE IF NOT EXISTS hrm_performance_settings (
        id                      SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        attendance_weight       NUMERIC(5,4) NOT NULL DEFAULT 0.65 CHECK (attendance_weight >= 0 AND attendance_weight <= 1),
        punctuality_weight      NUMERIC(5,4) NOT NULL DEFAULT 0.25 CHECK (punctuality_weight >= 0 AND punctuality_weight <= 1),
        overtime_weight         NUMERIC(5,4) NOT NULL DEFAULT 0.10 CHECK (overtime_weight >= 0 AND overtime_weight <= 1),
        overtime_points_per_hour NUMERIC(8,2) NOT NULL DEFAULT 10 CHECK (overtime_points_per_hour >= 0),
        updated_by              UUID REFERENCES users(id) ON DELETE SET NULL,
        updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      INSERT INTO hrm_performance_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

      -- ------------------------------------------------------------------
      -- Login sessions & active usage tracking
      -- Session duration = login_at -> logout_at (or last_seen_at while open).
      -- Active usage seconds accumulate from authenticated client heartbeats.
      -- ------------------------------------------------------------------
      CREATE TABLE IF NOT EXISTS user_activity_sessions (
        id                  UUID PRIMARY KEY,
        user_id             UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        employee_id         UUID REFERENCES employees(id) ON DELETE SET NULL,
        refresh_token_hash  CHAR(64) UNIQUE,
        login_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_seen_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_active_at      TIMESTAMPTZ,
        active_seconds      INTEGER NOT NULL DEFAULT 0 CHECK (active_seconds >= 0),
        logout_at           TIMESTAMPTZ,
        ended_reason        VARCHAR(20) CHECK (ended_reason IN ('logout','rotated','expired','admin')),
        ip_address          VARCHAR(80),
        user_agent          TEXT,
        created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_activity_sessions_user
        ON user_activity_sessions(user_id, login_at DESC);
      CREATE INDEX IF NOT EXISTS idx_activity_sessions_employee
        ON user_activity_sessions(employee_id, login_at DESC);
      CREATE INDEX IF NOT EXISTS idx_activity_sessions_login
        ON user_activity_sessions(login_at DESC);
    `);
  },

  async seedDefaults(): Promise<void> {
    await query(`
      INSERT INTO payroll_policies (version, effective_from, currency, notes)
      SELECT 1, DATE '2020-01-01', 'BDT', 'Default payroll policy'
      WHERE NOT EXISTS (SELECT 1 FROM payroll_policies);
    `);

    await query(`
      INSERT INTO leave_types (code, name, is_paid, annual_quota_days)
      VALUES
        ('annual', 'Annual Leave', TRUE, 18),
        ('sick', 'Sick Leave', TRUE, 14),
        ('casual', 'Casual Leave', TRUE, 10),
        ('unpaid', 'Unpaid Leave', FALSE, 0)
      ON CONFLICT (code) DO NOTHING;
    `);

    // Seed sensible default shift templates only when no shifts exist yet.
    // Admins can freely edit or add more shifts; employees override via work config.
    await query(`
      INSERT INTO shifts (name, start_time, end_time, crosses_midnight, break_minutes, grace_late_minutes, grace_early_minutes)
      SELECT v.name, v.start_time::time, v.end_time::time, FALSE, v.break_minutes, 0, 0
      FROM (VALUES
        ('Part-time (9:00 AM - 1:00 PM)', '09:00', '13:00', 0),
        ('Full-time (9:00 AM - 5:00 PM)', '09:00', '17:00', 60),
        ('Night Shift (5:00 PM - 9:00 PM)', '17:00', '21:00', 0)
      ) AS v(name, start_time, end_time, break_minutes)
      WHERE NOT EXISTS (SELECT 1 FROM shifts);
    `);
  },
};
