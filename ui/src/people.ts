// A person as the console names them (RFC 0006 D13): their name when their
// identity provider gave one, else a short form of their subject, never the
// raw 64-character hash.

import type { Author } from "@/api/generated/types.gen";
import { i18n } from "@/i18n";

/** Who wrote a revision: "Alice (laptop)", the device alone when its owner has
 * no name, or "key recap". */
export function authorLabel(author: Author): string {
  const t = i18n.global.t;
  const { kind, name, person } = author;
  if (kind === "key") return t("reader.byKey", { name });
  return person ? t("reader.byPerson", { person, device: name }) : name;
}

/** What to show, and the full subject for the tooltip. */
export function personLabel(
  subject: string,
  name: string | null | undefined,
  unnamed: (id: string) => string,
): { label: string; title: string } {
  const label =
    name && name.trim() !== ""
      ? name
      : unnamed(subject.length > 12 ? subject.slice(0, 6) : subject);
  return { label, title: subject };
}
