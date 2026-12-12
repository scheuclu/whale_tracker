import type Database from "better-sqlite3";
import { getDb } from "./db";
import type { BasketDay, BasketModel, BasketPopulation } from "./basket";

/**
 * Congress vs S&P 500 and Insiders vs S&P 500 — `basket_levels` /
 * `basket_model` (schema 20) and `insider_basket_levels` /
 * `insider_basket_model` (schema 21) in src/whale/db.py, written by
 * src/whale/basket.py.
 *
 * Equal-weight indexes of the stocks in the track-record decisions: bought
 * and sold apart, on the trade clock and the disclosure clock, each decision
 * held 90 trading days and weighing one, against SPY. No bracket, value or
 * amount enters them and they are nobody's portfolio. The two populations
 * live in tables of their own and are never one line. Every level is derived
 * once in Python and only read here.
 *
 * The committed database gains these tables only on the pipeline's first run
 * after the merge, and a line only once its baskets are populated, so the
 * query says `available: false` and the page says "being computed".
 */

const PREFIX: Record<BasketPopulation, string> = { congress: "", insiders: "insider_" };

export function hasBasketTables(db: Database.Database, population: BasketPopulation = "congress"): boolean {
  const tables = [`${PREFIX[population]}basket_levels`, `${PREFIX[population]}basket_model`];
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM sqlite_master
       WHERE type = 'table' AND name IN (${tables.map(() => "?").join(", ")})`
    )
    .get(...tables) as { n: number };
  return row.n === tables.length;
}

export type Basket =
  | { available: false }
  | { available: true; model: BasketModel; days: BasketDay[] };

export async function getBasket(population: BasketPopulation = "congress"): Promise<Basket> {
  const db = await getDb();
  if (!hasBasketTables(db, population)) return { available: false };
  const p = PREFIX[population];
  const model = db
    .prepare(
      `SELECT hold_sessions, min_constituents, start_date, through, provisional_after,
              decisions_bought, decisions_sold, min_entry_close, decisions_under_floor
       FROM ${p}basket_model WHERE id = 1`
    )
    .get() as BasketModel | undefined;
  if (!model) return { available: false };
  const days = db
    .prepare(
      `SELECT date, spy, bought_trade, sold_trade, bought_disclosure, sold_disclosure,
              n_bought_trade, n_sold_trade, n_bought_disclosure, n_sold_disclosure
       FROM ${p}basket_levels ORDER BY date`
    )
    .all() as BasketDay[];
  // Two sessions make a line; one is a dot at 100.
  if (days.length < 2) return { available: false };
  return { available: true, model, days };
}
