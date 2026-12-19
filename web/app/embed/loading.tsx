/**
 * While an embed renders: an empty frame of the same shape, not the site's
 * page skeleton (app/loading.tsx), which assumes the site's chrome around it.
 */
export default function Loading() {
  return (
    <div className="flex h-dvh flex-col rounded-[14px] bg-card ring-1 ring-inset ring-border" aria-busy="true">
      <span className="sr-only">Loading</span>
    </div>
  );
}
