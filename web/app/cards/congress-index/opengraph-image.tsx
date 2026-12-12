import { CARD_SIZE } from "../../share-card";
import { renderIndexCard } from "../index-card";

/** The card for `/rankings?view=index` (app/cards/index-card.tsx). */

export const alt =
  "Congress vs S&P 500 on FatCat Watch: an index of the stocks members of Congress bought and of the ones they sold, against the S&P 500";
export const size = CARD_SIZE;
export const contentType = "image/png";
export const revalidate = 3600;

export default function Image() {
  return renderIndexCard("congress");
}
