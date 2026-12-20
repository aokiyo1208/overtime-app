import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: (url: string) => { throw new Error(`REDIRECT:${url}`); } }));
vi.mock("@/lib/session", () => ({ requireAdmin: async () => ({ id: "admin" }), requireUser: async () => ({ id: "member", name: "検証社員" }) }));
vi.mock("@/lib/notify", () => ({ notify: vi.fn() }));
import { db } from "./db";
import * as t from "@/db/schema";
import { createRequest } from "@/app/(member)/actions";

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
});
