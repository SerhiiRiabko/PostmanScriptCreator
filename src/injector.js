'use strict';

function injectScripts(collection, scriptMap) {
  const updated = JSON.parse(JSON.stringify(collection));
  processItems(updated.item || [], scriptMap);
  return updated;
}

function processItems(items, scriptMap) {
  for (const item of items) {
    if (item.item) {
      processItems(item.item, scriptMap);
    } else {
      const scripts = scriptMap[item.id];
      if (!scripts) continue;

      if (!item.event) item.event = [];

      if (scripts.prerequest) {
        const existing = item.event.find(e => e.listen === 'prerequest');
        if (existing) {
          existing.script = { type: 'text/javascript', exec: scripts.prerequest.split('\n') };
        } else {
          item.event.push({
            listen: 'prerequest',
            script: { type: 'text/javascript', exec: scripts.prerequest.split('\n') },
          });
        }
      }

      if (scripts.test) {
        const existing = item.event.find(e => e.listen === 'test');
        if (existing) {
          existing.script = { type: 'text/javascript', exec: scripts.test.split('\n') };
        } else {
          item.event.push({
            listen: 'test',
            script: { type: 'text/javascript', exec: scripts.test.split('\n') },
          });
        }
      }
    }
  }
}

/* Walks Postman folders. Depth and count are capped so a hostile file
   cannot blow the stack or memory. */
function flattenRequests(items, { maxDepth = 30, maxItems = 2000 } = {}, result = [], depth = 0) {
  if (!Array.isArray(items) || depth > maxDepth) return result;
  for (const item of items) {
    if (result.length >= maxItems) break;
    if (!item || typeof item !== 'object') continue;
    if (Array.isArray(item.item)) {
      flattenRequests(item.item, { maxDepth, maxItems }, result, depth + 1);
    } else if (item.request && typeof item.request === 'object') {
      result.push(item);
    }
  }
  return result;
}

module.exports = { injectScripts, flattenRequests };
