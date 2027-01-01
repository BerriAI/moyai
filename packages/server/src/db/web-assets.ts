import type pg from "pg"

type WebAsset = { path: string; body: Buffer }

export class PostgresWebAssets {
  constructor(private readonly pool: pg.Pool) {}

  async publish(assets: WebAsset[]) {
    if (!assets.length) return
    await this.pool.query(`INSERT INTO web_assets (path, body)
      SELECT * FROM unnest($1::text[], $2::bytea[]) ORDER BY 1
      ON CONFLICT (path) DO UPDATE SET last_seen_at = NOW()`,
    [assets.map(asset => asset.path), assets.map(asset => asset.body)])
    await this.pool.query("DELETE FROM web_assets WHERE last_seen_at < NOW() - INTERVAL '7 days'")
  }

  async find(paths: string[], preferred: string[]) {
    const { rows } = await this.pool.query<{ path: string; body: Buffer | null }>(`
      SELECT path, CASE WHEN path = ANY($2::text[]) THEN body END AS body
      FROM web_assets WHERE path = ANY($1::text[])
      ORDER BY array_position($2::text[], path) NULLS LAST LIMIT 1`, [paths, preferred])
    return rows[0]
  }
}
