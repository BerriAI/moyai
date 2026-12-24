import type pg from "pg"
import type { Page } from "@moyai/shared"
import { PageUsage } from "./payload.js"

// Only daily totals per page are stored. The browser says whether this is its first
// visit to the page today, so nothing here can be traced to a person.

type Query = Pick<pg.PoolClient, "query">

const utcDay = (at: Date) => at.toISOString().slice(0, 10)

export async function recordPageView(db: Query, page: Page, firstToday: boolean, now = new Date()): Promise<void> {
  await db.query(
    `INSERT INTO page_usage (day, page, views, visitors) VALUES ($1, $2, 1, $3)
     ON CONFLICT (day, page) DO UPDATE SET views = page_usage.views + 1, visitors = page_usage.visitors + EXCLUDED.visitors`,
    [utcDay(now), page, firstToday ? 1 : 0],
  )
}

/**
 * Totals for whole UTC days: the day containing `from`, up to but not including the day
 * containing `to`. Without `to`, just the day containing `from`.
 */
export async function readPageUsage(db: Query, from: Date, to?: Date): Promise<PageUsage> {
  const { rows } = to
    ? await db.query(
      `SELECT page, sum(views) AS views, sum(visitors) AS visitors FROM page_usage
       WHERE day >= $1 AND day < $2 GROUP BY page`,
      [utcDay(from), utcDay(to)],
    )
    : await db.query("SELECT page, views, visitors FROM page_usage WHERE day = $1", [utcDay(from)])
  return new PageUsage(new Map(rows.map(row => [row.page as Page, { views: Number(row.views), visitors: Number(row.visitors) }])))
}

export async function prunePageUsage(db: Query, before: Date): Promise<void> {
  await db.query("DELETE FROM page_usage WHERE day < $1", [utcDay(before)])
}
