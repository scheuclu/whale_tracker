import type Database from "better-sqlite3";
import { getDb } from "./db";
import type { BasketDay, BasketModel } from "./basket";

/**
 * Congress vs S&P 500 — `basket_levels` and `basket_model` in
 * src/whale/db.py (schema 20), written by src/whale/basket.py.
 *
 * An equal-weight index of the stocks in members' track-record decisions:
 * bought and sold apart, on the trade clock and the disclosure clock, each
 * decision held 90 trading days and weighing one, against SPY. No bracket or
 * amount enters it and it is nobody's portfolio. Every level is derived once
 * in Python and only read here.
 *
 * The committed database gains these tables only on the pipeline's first run
 * after the merge, and the line only once its first fill is complete, so the
 * query says `available: false` and the page says "being computed".
 */

const TABLES = ["basket_levels", "basket_model"];

export function hasBasketTables(db: Database.Database): boolean {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM sqlite_master
       WHERE type = 'table' AND name IN (${TABLES.map(() => "?").join(", ")})`
    )
    .get(...TABLES) as { n: number };
  return row.n === TABLES.length;
}

export type Basket =
  | { available: false }
  | { available: true; model: BasketModel; days: BasketDay[] };

export async function getBasket(): Promise<Basket> {
  const db = await getDb();
  if (!hasBasketTables(db)) return { available: false };
  const model = db
    .prepare(
      `SELECT hold_sessions, min_constituents, start_date, through, provisional_after,
              decisions_bought, decisions_sold, min_entry_close, decisions_under_floor
       FROM basket_model WHERE id = 1`
    )
    .get() as BasketModel | undefined;
  if (!model) return { available: false };
  const days = db
    .prepare(
      `SELECT date, spy, bought_trade, sold_trade, bought_disclosure, sold_disclosure,
              n_bought_trade, n_sold_trade, n_bought_disclosure, n_sold_disclosure
       FROM basket_levels ORDER BY date`
    )
    .all() as BasketDay[];
  // Two sessions make a line; one is a dot at 100.
  if (days.length < 2) return { available: false };
  return { available: true, model, days };
}
