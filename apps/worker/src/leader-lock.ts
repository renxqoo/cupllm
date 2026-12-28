import { releaseAdvisorySessionLock, tryAdvisorySessionLock } from "@gateway/db";
import type { SQL } from "bun";

export type WorkerLeaderLock = {
  isLeader(): boolean;
  ensureLeadership(): Promise<boolean>;
  releaseLeadership(): Promise<void>;
  setStopped(value: boolean): void;
  awaitPendingCheck(): Promise<void>;
};

export function createWorkerLeaderLock(db: SQL, leaderLockKey: number): WorkerLeaderLock {
  let reservedConn: Awaited<ReturnType<SQL["reserve"]>> | null = null;
  let hasLeadership = false;
  let stopped = false;
  let leadershipCheck: Promise<boolean> | null = null;

  function dropReservedConn(): void {
    hasLeadership = false;
    if (!reservedConn) return;
    const conn = reservedConn;
    reservedConn = null;
    try {
      conn.release();
    } catch {
      void 0;
    }
  }

  async function checkLeadership(): Promise<boolean> {
    if (stopped) return false;
    if (hasLeadership && reservedConn) {
      try {
        const [lock] = await reservedConn<{ held: boolean }[]>`
          SELECT NOT pg_is_in_recovery() AND EXISTS (
            SELECT 1
            FROM pg_locks
            WHERE locktype = 'advisory'
              AND pid = pg_backend_pid()
              AND objsubid = 1
              AND ((classid::bigint << 32) | objid::bigint) = ${leaderLockKey}
              AND mode = 'ExclusiveLock'
              AND granted
          ) AS held
        `;
        if (lock?.held) {
          return true;
        }
      } catch {
        void 0;
      }
      dropReservedConn();
    }

    try {
      if (!reservedConn) {
        reservedConn = await db.reserve();
      }
      const [writableRow] = await reservedConn<{ writable: boolean }[]>`
        SELECT NOT pg_is_in_recovery() AND current_setting('transaction_read_only') = 'off' AS writable
      `;
      if (!writableRow?.writable) {
        dropReservedConn();
        return false;
      }
      const locked = await tryAdvisorySessionLock(reservedConn, leaderLockKey);
      hasLeadership = locked;
      if (!locked) {
        dropReservedConn();
      }
      return hasLeadership;
    } catch {
      dropReservedConn();
      return false;
    }
  }

  return {
    isLeader: () => hasLeadership,

    ensureLeadership() {
      leadershipCheck ??= checkLeadership().finally(() => {
        leadershipCheck = null;
      });
      return leadershipCheck;
    },

    async releaseLeadership() {
      const wasLeader = hasLeadership;
      hasLeadership = false;
      if (!reservedConn) return;
      const conn = reservedConn;
      reservedConn = null;
      try {
        if (wasLeader) {
          await releaseAdvisorySessionLock(conn, leaderLockKey);
        }
      } catch {
        void 0;
      } finally {
        try {
          conn.release();
        } catch {
          void 0;
        }
      }
    },

    setStopped(value: boolean) {
      stopped = value;
    },

    async awaitPendingCheck() {
      await leadershipCheck;
    },
  };
}
