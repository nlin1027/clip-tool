/** Order and search of the grid. Pure. */

export interface Listed {
  name: string;
  modified: number;
}

/** Every word of the query must appear somewhere in the name, ignoring case. */
export function matchesQuery(name: string, query: string): boolean {
  const text = name.toLocaleLowerCase();
  return query.toLocaleLowerCase().split(/\s+/).every((word) => text.includes(word));
}

/** Newest first; equal times by name, higher numbers first. */
export function selectClips<T extends Listed>(clips: Iterable<T>, query: string): T[] {
  return [...clips]
    .filter((c) => matchesQuery(c.name, query))
    .sort((a, b) => b.modified - a.modified || b.name.localeCompare(a.name, undefined, { numeric: true }));
}
