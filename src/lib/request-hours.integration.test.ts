import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: (url: string) => { throw new Error(`REDIRECT:${url}`); } }));
vi.mock("@/lib/session", () => ({ requireAdmin: async () => ({ id: "admin" }), requireUser: async () => ({ id: "member", name: "検証社員" }) }));
vi.mock("@/lib/notify", () => ({ notify: vi.fn() }));
import { db } from "./db";
import * as t from "@/db/schema";
import { createRequest, startStamp } from "@/app/(member)/actions";
import { createCorrection } from "./corrections";
import { correctRecord } from "@/app/admin/actions";
import { jstDateTime } from "./time";

const enabled = process.env.CLOCK_INTEGRATION === "1";
const fd = (v: Record<string, string>) => { const f = new FormData(); for (const [k, x] of Object.entries({ task: "書類作成", reason: "検証", ...v })) f.set(k, x); return f; };
async function submit(v: Record<string, string>) {
  try { await createRequest(fd(v)); return "NO_REDIRECT"; }
  catch (e) {
    const m = decodeURIComponent(String(e));
    if (!m.includes("REDIRECT:")) throw e;
    return m.includes("REDIRECT:/history?msg=") ? "OK" : m;
  }
}
const count = async () => (await db.select().from(t.overtimeRequests)).length;
// 2026-12-21 は月曜（平日）、2026-12-20 は日曜
const WEEKDAY = "2026-12-21";
const SUNDAY = "2026-12-20";

describe.skipIf(!enabled)("overtime request hours integration (disposable loopback PostgreSQL only)", () => {
  beforeAll(() => {
    const u = new URL(process.env.DATABASE_URL ?? "");
    if (!["127.0.0.1", "localhost"].includes(u.hostname) || u.pathname !== "/clock_correction_test") throw new Error("Refusing non-isolated database");
  });
  beforeEach(async () => {
    await db.execute(sql`truncate table time_correction_requests, change_logs, time_records, monthly_summaries, monthly_closes, overtime_requests, salaries, employees, settings, holidays cascade`);
    await db.insert(t.employees).values([{ id: "member", name: "検証社員", email: "member@example.com" }]);
    await db.insert(t.settings).values({ id: 1 });
  });
  afterAll(async () => { const g = globalThis as unknown as { pool?: { end(): Promise<void> } }; await g.pool?.end(); });

  it("平日17:00開始は拒否され、保存されない", async () => {
    expect(await submit({ workDate: WEEKDAY, start: "17:00", end: "19:00" })).toContain("18:00以降");
    expect(await count()).toBe(0);
  });
  it("平日18:00開始は受け付ける", async () => {
    expect(await submit({ workDate: WEEKDAY, start: "18:00", end: "20:00" })).toBe("OK");
    expect(await count()).toBe(1);
  });
  it("平日の日中（10:00〜12:00）は拒否", async () => {
    expect(await submit({ workDate: WEEKDAY, start: "10:00", end: "12:00" })).toContain("18:00以降");
    expect(await count()).toBe(0);
  });
  it("平日の深夜〜翌朝（22:00〜02:00）は受け付ける", async () => {
    expect(await submit({ workDate: WEEKDAY, start: "22:00", end: "02:00" })).toBe("OK");
  });
  it("日曜（所定休日）は日中でも受け付ける", async () => {
    expect(await submit({ workDate: SUNDAY, start: "10:00", end: "15:00" })).toBe("OK");
  });
  it("会社の休日として登録した平日は日中でも受け付ける", async () => {
    await db.insert(t.holidays).values({ date: WEEKDAY, name: "夏季休業", isLegal: false });
    expect(await submit({ workDate: WEEKDAY, start: "10:00", end: "15:00" })).toBe("OK");
  });
  it("拒否後に18:00以降で出し直すと通る", async () => {
    await submit({ workDate: WEEKDAY, start: "17:00", end: "19:00" });
    expect(await submit({ workDate: WEEKDAY, start: "18:00", end: "19:00" })).toBe("OK");
    expect((await db.query.overtimeRequests.findMany({ where: eq(t.overtimeRequests.employeeId, "member") }))).toHaveLength(1);
  });

  it("打刻の修正申請で9〜18時に重なる時間は拒否される", async () => {
    const day = "2026-12-14"; // 月曜・過去日
    await db.insert(t.overtimeRequests).values({ id: "r1", employeeId: "member", workDate: day, plannedStart: jstDateTime(day, "18:00"), plannedEnd: jstDateTime(day, "20:00"), task: "x", reason: "y", status: "APPROVED" });
    const input = (start: string, end: string) => ({ startDate: day, start, endDate: day, end, breakMinutes: "0", reason: "打刻を忘れたため" });
    await expect(createCorrection(db, "member", "r1", input("17:00", "20:00"))).rejects.toThrow("18:00以降");
    await expect(createCorrection(db, "member", "r1", input("18:00", "20:00"))).resolves.toMatchObject({ status: "PENDING" });
  });
  it("管理者の打刻修正でも9〜18時に重なる時間は拒否される", async () => {
    const day = "2026-12-14";
    await db.insert(t.overtimeRequests).values({ id: "r2", employeeId: "member", workDate: day, plannedStart: jstDateTime(day, "18:00"), plannedEnd: jstDateTime(day, "20:00"), task: "x", reason: "y", status: "APPROVED" });
    await db.insert(t.timeRecords).values({ id: "rec2", requestId: "r2", employeeId: "member", startedAt: jstDateTime(day, "18:00"), endedAt: jstDateTime(day, "20:00") });
    const run = async (start: string, end: string) => { const f = new FormData(); f.set("recordId", "rec2"); f.set("start", start); f.set("end", end); f.set("breakMinutes", "0"); f.set("reason", "検証"); f.set("to", "/admin/employees"); try { await correctRecord(f); } catch (e) { return decodeURIComponent(String(e)); } return "NO_REDIRECT"; };
    expect(await run("16:00", "20:00")).toContain("18:00以降");
    expect(await run("18:30", "20:00")).toContain("打刻を修正しました");
  });
  it("平日の日中は開始打刻できず、18時以降なら打刻できる", async () => {
    const day = "2026-12-21"; // 月曜
    await db.insert(t.overtimeRequests).values({ id: "r3", employeeId: "member", workDate: day, plannedStart: jstDateTime(day, "18:00"), plannedEnd: jstDateTime(day, "20:00"), task: "x", reason: "y", status: "APPROVED" });
    const stamp = async () => { const f = new FormData(); f.set("id", "r3"); try { await startStamp(f); } catch (e) { return decodeURIComponent(String(e)); } return "NO_REDIRECT"; };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-21T10:00:00+09:00"));
      expect(await stamp()).toContain("勤務時間のため");
      expect(await db.query.timeRecords.findFirst({ where: eq(t.timeRecords.requestId, "r3") })).toBeUndefined();
      vi.setSystemTime(new Date("2026-12-21T18:30:00+09:00"));
      await stamp();
      expect(await db.query.timeRecords.findFirst({ where: eq(t.timeRecords.requestId, "r3") })).toBeDefined();
    } finally { vi.useRealTimers(); }
  });
});
