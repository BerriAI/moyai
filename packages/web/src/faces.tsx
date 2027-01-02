// People as initials. Kept apart from brand.tsx, which loads the logo image, so a component tested outside the bundler can draw them.
// The styles are in brand.css.

export function Initials({ name }: { name: string }) {
  const initials = name.trim().split(/\s+/).slice(0, 2).map(word => word[0]?.toUpperCase()).join("")
  return <span className="initials" aria-hidden="true">{initials || "?"}</span>
}

/** How many teammates a row of faces draws before the rest become a count. */
export const MAX_FACES = 3

/** The teammates who joined a session, as the faces to draw, how many are left over, and the words that say the same. */
export function joinedFaces(names: readonly string[]): { shown: string[]; more: number; label: string } {
  const shown = names.slice(0, MAX_FACES)
  const more = names.length - shown.length
  const listed = more ? [...shown, `${more} more`] : shown
  const label = listed.length > 1 ? `${listed.slice(0, -1).join(", ")} and ${listed.at(-1)}` : listed.join("")
  return { shown, more, label: `Joined by ${label}` }
}

/** The teammates who joined a session, as overlapping initials. `compact` fits a 12px byline with one letter each. */
export function Faces({ names, compact }: { names: readonly string[]; compact?: boolean }) {
  if (!names.length) return null
  const { shown, more, label } = joinedFaces(names)
  return <span className="faces" data-compact={compact || undefined} role="img" aria-label={label} title={`Joined by ${names.join(", ")}`}>
    {shown.map((name, index) => <Initials key={index} name={compact ? name.trim().split(/\s+/)[0] : name} />)}
    {more > 0 && <span className="faces-more" aria-hidden="true">+{more}</span>}
  </span>
}
