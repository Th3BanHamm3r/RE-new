// Cheerio's selector engine still uses these deprecated domutils 3 exports.
// Keep the actual traversals in the patched domutils 4 implementation.
export * from "domutils-current";
export {
  isTag,
  isText,
  isCDATA,
  isComment,
  isDocument,
  hasChildren,
} from "domhandler";
export function findOneChild(test, nodes) {
  return nodes.find(test);
}
