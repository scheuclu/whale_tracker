import Image from "next/image";
import art from "./home-hero.png";

/*
 * The landing page's art, in one place: to change it, replace
 * `home-hero.png` (any size; a cut-out on a transparent ground sits on the
 * page in light and dark mode alike) and rewrite the alt text below. Nothing
 * else names the file.
 *
 * It sits in the hero, above the fold on every width, so it is the likely
 * Largest Contentful Paint: loaded eagerly at high fetch priority (the
 * Next 16 guidance over `preload`), never lazily. The 1.2 MP PNG source is
 * never sent as is: the optimizer (/_next/image, same origin, so the CSP's
 * `img-src 'self'` covers it) serves a WebP at the width `sizes` asks for,
 * about 30–120 KB depending on the screen.
 */

export const HERO_ART_ALT =
  "Satirical illustration: Nancy Pelosi drawn as a fat cat with cat ears and paws, in a pinstripe suit with a cigar, sitting in a pile of cash, gold coins and stock certificates, holding up a phone whose chart reads “Insider gains”.";

/**
 * The slot's rendered width at each breakpoint, mirroring the hero grid in
 * app/page.tsx (18rem on a phone, 26rem stacked on a tablet, the 28rem
 * column beside the headline from `lg`). Keep the two in step: a `sizes`
 * wider than the slot sends bytes nobody sees.
 */
const SIZES = "(min-width: 1024px) 28rem, (min-width: 640px) 26rem, 18rem";

export function HeroArt({ className }: { className?: string }) {
  return (
    <Image
      src={art}
      alt={HERO_ART_ALT}
      sizes={SIZES}
      loading="eager"
      fetchPriority="high"
      placeholder="blur"
      className={className}
    />
  );
}
