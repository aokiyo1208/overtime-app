import "server-only";
import { and, eq } from "drizzle-orm";
import { employees } from "@/db/schema";
import { db } from "./db";
import { notify } from "./notify";

/** 管理者あての通知に載せる承認画面のURL。APP_URL を優先し、なければVercelの本番ドメインを使う。 */
export function approvalsUrl(): string | null {
  const base = process.env.APP_URL?.trim() || (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : "");
  return base ? `${base.replace(/\/+$/, "")}/admin/approvals` : null;
}

/**
 * 有効な管理者全員に、承認が必要な申請が届いたことを知らせる。
 * 本文の最後に承認画面のURLを付ける。送れなくても呼び出し元の処理は止めない。
 */
export async function notifyAdmins(subject: string, body: string): Promise<void> {
  try {
    const admins = await db.query.employees.findMany({ where: and(eq(employees.role, "ADMIN"), eq(employees.isActive, true)), columns: { email: true } });
    if (admins.length === 0) return;
    const url = approvalsUrl();
    await notify(admins.map((a) => a.email).join(", "), subject, `${body}\n\n${url ? `承認はこちら：${url}` : "承認画面で確認してください。"}`);
  } catch (e) {
    console.error("[notify] 管理者への通知に失敗しました", e);
  }
}
