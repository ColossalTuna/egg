// What the type checker sees in place of the loot dataset, through the `#loot-dataset` entry in lib's package.json.
// Bundlers take that entry's `default` and load the JSON. Imported by path, the 84MB file would be parsed for a type
// `loot-json.ts` casts away, which runs the ascension planner's type check out of memory.
declare const data: unknown;
export default data;
