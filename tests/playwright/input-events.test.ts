import { expect } from "vitest";
import { test } from "../browser.js";

test("0038 reports macOS wheel ticks at 40 pixels per notch", async ({
	run,
}) => {
	await run.page(async (page) => {
		await page.setContent('<div style="height:2000px"></div>');
		await page.evaluate(() => {
			(globalThis as any).wheel = new Promise((resolve) =>
				addEventListener(
					"wheel",
					(event) => {
						resolve({
							deltaY: event.deltaY,
							wheelDeltaY: (event as WheelEvent & { wheelDeltaY: number })
								.wheelDeltaY,
						});
					},
					{ once: true },
				),
			);
		});
		await page.mouse.move(20, 20);
		await page.mouse.wheel(0, 300);
		expect(await page.evaluate(() => navigator.platform)).toBe("MacIntel");
		expect(await page.evaluate(() => (globalThis as any).wheel)).toEqual({
			deltaY: 300,
			wheelDeltaY: -900,
		});
	});
});

test("0039 keeps the left button down through the drop", async ({ run }) => {
	await run.page(async (page) => {
		await page.setContent(`
   <div id="source" draggable="true" style="width: 100px; height: 100px">drag</div>
   <div id="target" style="width: 100px; height: 100px; margin-top: 50px">drop</div>
   <script>
    window.buttons = {};
    for (const type of ['drag', 'dragenter', 'dragover', 'drop', 'dragend'])
     addEventListener(type, e => {
      if (type !== 'dragend') e.preventDefault();
      window.buttons[type] = e.buttons;
     });
   </script>
  `);
		await page.dragAndDrop("#source", "#target");
		await page.waitForFunction("'dragend' in window.buttons");
		expect(await page.evaluate("window.buttons")).toEqual({
			drag: 1,
			dragenter: 1,
			dragover: 1,
			drop: 1,
			dragend: 0,
		});
	});
});

test("0040 trusts driver choices and leaves both page-world event paths untrusted", async ({
	run,
}) => {
	await run.page(async (page) => {
		await page.setContent(`
   <select><option>a</option><option>b</option></select><input type="date"><button>b</button>
   <script>
    window.trusted = [];
    for (const type of ['input','change','click'])
      addEventListener(type, e => window.trusted.push([e.target.tagName + '.' + type, e.isTrusted]), true);
   </script>
  `);
		await page.selectOption("select", "b");
		await page.fill("input", "2024-05-06");
		await page.evaluate(() =>
			document
				.querySelector("button")
				?.dispatchEvent(new MouseEvent("click", { bubbles: true })),
		);
		await page.dispatchEvent("button", "click");
		expect(await page.evaluate("window.trusted")).toEqual([
			["SELECT.input", true],
			["SELECT.change", true],
			["INPUT.input", true],
			["INPUT.change", true],
			["BUTTON.click", false],
			["BUTTON.click", false],
		]);
	});
});

test("0042 only automation can traverse a closed shadow root", async ({
	run,
}) => {
	await run.page(async (page) => {
		await page.setContent(`<div id="host"></div><script>
   document.getElementById('host').attachShadow({mode: 'closed'}).innerHTML = '<button>inside</button>';
  </script>`);
		expect(await page.getByRole("button", { name: "inside" }).count()).toBe(1);
		expect(
			await page.evaluate(() => document.querySelector("#host")?.shadowRoot),
		).toBeNull();
	});
});
