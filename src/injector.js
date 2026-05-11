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

function flattenRequests(items, result = []) {
  for (const item of items) {
    if (item.item) {
      flattenRequests(item.item, result);
    } else if (item.request) {
      result.push(item);
    }
  }
  return result;
}

module.exports = { injectScripts, flattenRequests };
