// JSON that Firestore cannot take as fields.
//
// A Firestore document holds at most 1 MiB and 40,000 index entries. It takes
// no list inside a list, no field without a name or named like __this__, and no
// half of an emoji. A private backup is one person's whole work and breaks one
// of those rules sooner or later, so it is stored as compressed JSON text, to
// which none of them apply. The document holds the first piece of it and the
// `parts` collection below that document the others. Write them in one
// transaction and read them in one: then what is read is always complete,
// whichever of two saves came last.
import {DocumentData, DocumentReference, DocumentSnapshot, Transaction} from "firebase-admin/firestore";
import {promisify} from "node:util";
import {gunzip, gzip} from "node:zlib";

const compress = promisify(gzip);
const expand = promisify(gunzip);

/** What one document holds of the text, with room left for its other fields. */
const pieceBytes = 900 * 1024;
const maxFields = 5000;
const maxFieldBytes = 256 * 1024;
const maxDepth = 12;

/** Compresses [json] into the pieces [writePacked] stores. */
export async function pack(json: string): Promise<Buffer[]> {
  const bytes = await compress(json);
  const pieces: Buffer[] = [];
  for (let at = 0; at < bytes.length; at += pieceBytes) pieces.push(bytes.subarray(at, at + pieceBytes));
  return pieces;
}

/** How many documents below [doc] belong to it. */
export function partCount(doc: DocumentSnapshot): number {
  return Number(doc.get("json_parts") ?? 0);
}

function part(ref: DocumentReference, index: number): DocumentReference {
  return ref.collection("parts").doc(String(index));
}

/**
 * Replaces [ref], which had [partsBefore] parts, with [fields] and the text in
 * [pieces]. Without pieces, [fields] are all there is to store.
 */
export function writePacked(tx: Transaction, ref: DocumentReference, fields: DocumentData,
  pieces: Buffer[], partsBefore: number): void {
  const [first, ...rest] = pieces;
  tx.set(ref, first ? {...fields, json_gzip: first, json_parts: rest.length} : fields);
  rest.forEach((data, index) => tx.set(part(ref, index), {data}));
  for (let index = rest.length; index < partsBefore; index++) tx.delete(part(ref, index));
}

/** Whether [doc] holds compressed text rather than fields. */
export function isPacked(doc: DocumentSnapshot): boolean {
  return doc.get("json_gzip") !== undefined;
}

/** The value [writePacked] stored in [doc]. */
export async function readPacked(tx: Transaction, doc: DocumentSnapshot): Promise<unknown> {
  const refs = Array.from({length: partCount(doc)}, (_, index) => part(doc.ref, index));
  const parts = refs.length ? await tx.getAll(...refs) : [];
  if (parts.some((each) => !each.exists)) throw new Error("A part of the stored JSON is missing.");
  const pieces = [doc.get("json_gzip"), ...parts.map((each) => each.get("data"))] as Buffer[];
  return JSON.parse((await expand(Buffer.concat(pieces))).toString("utf8"));
}

/** Whether Firestore takes [value] as fields, well within its limits. */
export function fitsFields(value: unknown, json: string): boolean {
  let fields = 0;
  const holds = (item: unknown, depth: number, inList: boolean): boolean => {
    if (++fields > maxFields || depth > maxDepth) return false;
    if (Array.isArray(item)) return !inList && item.every((each) => holds(each, depth + 1, true));
    if (item === null || typeof item !== "object") return true;
    return Object.entries(item).every(([name, each]) =>
      name !== "" && !/^__.*__$/s.test(name) && Buffer.byteLength(name) <= 400 && holds(each, depth + 1, false));
  };
  // JSON.stringify escapes only the halves of an emoji, never a whole one.
  return Buffer.byteLength(json) <= maxFieldBytes && !/\\ud[89a-f][0-9a-f]{2}/.test(json) && holds(value, 0, false);
}
