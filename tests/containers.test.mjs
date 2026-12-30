// Install a temporary copy in a disposable profile. Keep all test code and the
// one-shot loopback result channel outside of the packaged extension.
import test from "node:test";
import assert from "node:assert/strict";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { firefox } from "playwright";
import { cmd } from "web-ext";

test(
  "installed Firefox extension keeps helper and toolbar tabs in each source container",
  { timeout: 60000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "renew-container-"));
    let runner;
    const token = "/" + randomUUID() + "/";
    const { promise, resolve } = Promise.withResolvers();
    const receiver = createServer((req, res) => {
      if (req.url.startsWith(token))
        resolve(decodeURIComponent(req.url.slice(token.length)));
      res.writeHead(204, { Connection: "close" }).end();
    });
    t.after(async () => {
      try {
        await runner?.exit();
      } finally {
        receiver.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
      }
    });
    receiver.listen(0, "127.0.0.1");
    await once(receiver, "listening");
    const callback = "http://127.0.0.1:" + receiver.address().port + token;
    const manifest = JSON.parse(
      readFileSync(new URL("../manifest.json", import.meta.url), "utf8"),
    );
    assert.ok(manifest.permissions.includes("cookies"));
    const files = new Set([
      ...manifest.background.scripts,
      ...manifest.content_scripts[0].js,
      ...Object.values(manifest.icons),
      ...manifest.web_accessible_resources[0].resources,
    ]);
    for (const file of files)
      cpSync(new URL("../" + file, import.meta.url), join(dir, file));
    manifest.background.scripts.push("probe.js");
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
    writeFileSync(
      join(dir, "probe.js"),
      `
  (async function testStores(){
    const result=[];
    for(const cookieStoreId of ["firefox-default","firefox-container-1","firefox-container-2"]){
      const tab=await browser.tabs.create({cookieStoreId,url:"about:blank",active:false});
      if(tab.cookieStoreId!==cookieStoreId) throw Error("Source context unavailable");
      for(const active of [false,true]){
        const created=await openInContainer(tab,"about:blank",active);
        const loaded=await browser.tabs.get(created.id);
        result.push([loaded.cookieStoreId,loaded.windowId===tab.windowId,loaded.active]);
        await browser.tabs.remove(created.id);
      }
      await browser.tabs.remove(tab.id);
    }
    return JSON.stringify(result);
  })().catch(e=>"Firefox container test failed: "+e.message)
    .then(value=>browser.tabs.create({url:${JSON.stringify(callback)}+encodeURIComponent(value)}));
  `,
    );
    runner = await cmd.run(
      {
        sourceDir: dir,
        firefox: firefox.executablePath(),
        noReload: true,
        noInput: true,
        args: ["-headless"],
        startUrl: ["about:blank"],
        pref: {
          "privacy.userContext.enabled": true,
          "privacy.userContext.ui.enabled": true,
          "browser.startup.page": 0,
        },
      },
      { shouldExitProgram: false },
    );
    const timeout = setTimeout(
      () => resolve("Timed out waiting for the temporary extension"),
      25000,
    );
    t.after(() => clearTimeout(timeout));
    const result = await promise;
    assert.ok(result.startsWith("["), result);
    assert.deepEqual(
      JSON.parse(result),
      ["firefox-default", "firefox-container-1", "firefox-container-2"].flatMap(
        (id) => [
          [id, true, false],
          [id, true, true],
        ],
      ),
    );
  },
);
