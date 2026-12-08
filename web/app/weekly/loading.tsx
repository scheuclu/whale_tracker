import { GroupedListSkeleton, SectionTitleSkeleton, SkeletonPage, TilesSkeleton } from "../skeletons";

/** The weekly recap (archive and week pages): the quote tile, figures, then lists. */
export default function Loading() {
  return (
    <SkeletonPage label="weekly recap" head>
      <div className="tile h-36" />
      <TilesSkeleton count={4} />
      <section>
        <SectionTitleSkeleton width="w-40" />
        <GroupedListSkeleton rows={5} />
      </section>
    </SkeletonPage>
  );
}
