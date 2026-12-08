import { renderShareCard } from "./opengraph-image";

// The same card as opengraph-image. Config is restated rather than
// re-exported: Next reads these exports statically.
export const alt =
  "FatCat Watch — free email alerts when members of Congress disclose stock trades, with company-insider clusters, late filers and a track record";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";
export const revalidate = 3600;

export default function Image() {
  return renderShareCard();
}
