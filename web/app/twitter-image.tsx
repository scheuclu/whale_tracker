import { renderShareCard } from "./opengraph-image";

// The same card as opengraph-image. Config is restated rather than
// re-exported: Next reads these exports statically.
export const alt =
  "FatCat Watch — members of Congress ranked by how the stocks they traded moved against the S&P 500 afterwards, from the trade date and from the disclosure";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";
export const revalidate = 3600;

export default function Image() {
  return renderShareCard();
}
