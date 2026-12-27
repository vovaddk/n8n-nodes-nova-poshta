// Draws the pictures of the README: the ready workflows from their files, and real results of the
// nodes against the stand-in. These are drawings, not screenshots of the n8n editor.
//
//   npm run build && node scripts/pictures.mjs
//
// Needs an installed Chrome or Edge, or its path in CHROME_PATH. It runs without a window.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execute, order, startStandIn } from '../tests/helpers.mjs';
import { readWorkflow } from './prepare-workflow.mjs';

const docs = fileURLToPath(new URL('../docs/', import.meta.url));
const icon = readFileSync(new URL('../icons/novaPoshta.svg', import.meta.url)).toString('base64');
const chrome = [
	process.env.CHROME_PATH,
	'C:/Program Files/Google/Chrome/Application/chrome.exe',
	'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
	'/usr/bin/google-chrome',
	'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find((file) => file && existsSync(file));
if (!chrome) throw new Error('Set CHROME_PATH to a Chrome or Edge program');

const escape = (text) => String(text).replace(/[&<>"]/g, (sign) => `&#${sign.charCodeAt(0)};`);

const STYLE = `
	* { box-sizing: border-box; margin: 0; }
	body { width: 1200px; padding: 36px; background: #f5f6f8; color: #20242c;
		font: 16px/1.45 "Segoe UI", system-ui, sans-serif; }
	h2::first-letter { text-transform: uppercase; }
	h2 { font-size: 19px; font-weight: 600; margin-bottom: 12px; }
	section { background: #fff; border: 1px solid #dfe2e8; border-radius: 12px; padding: 22px 26px;
		margin-bottom: 22px; }
	section:last-child { margin-bottom: 0; }
	pre { font: 15px/1.5 Consolas, "DejaVu Sans Mono", monospace; white-space: pre-wrap; }
	.flow { position: relative; }
	.flow svg { position: absolute; inset: 0; width: 100%; height: 100%; }
	.node { position: absolute; display: flex; align-items: center; gap: 10px; height: 58px;
		padding: 0 12px; background: #fff; border: 2px solid #b9bfca; border-radius: 10px;
		font-size: 14px; line-height: 1.2; }
	.own { border-color: #2f6fde; background: #f3f7ff; }
	.start { border-left-width: 8px; }
	.node img { width: 24px; height: 24px; }
	.label { position: absolute; font-size: 12px; color: #5b6270; }
	.bad { color: #a3341f; }`;

const WIDTH = 168;
function drawFlow(name) {
	const workflow = readWorkflow(name);
	const nodes = workflow.nodes.filter(({ type }) => !type.endsWith('stickyNote'));
	const columns = [...new Set(nodes.map(({ position }) => position[0]))].sort((a, b) => a - b);
	const rows = [...new Set(nodes.map(({ position }) => position[1]))].sort((a, b) => a - b);
	const step = Math.min(270, (1074 - WIDTH) / (columns.length - 1));
	const width = step < WIDTH + 24 ? step - 24 : WIDTH;
	const place = ({ position }) => ({
		x: columns.indexOf(position[0]) * step,
		y: rows.indexOf(position[1]) * 44,
	});
	const byName = Object.fromEntries(nodes.map((node) => [node.name, node]));
	const lines = [];
	const labels = [];
	for (const [from, { main }] of Object.entries(workflow.connections)) {
		for (const [index, targets] of main.entries()) {
			for (const target of targets) {
				const a = place(byName[from]);
				const b = place(byName[target.node]);
				const [x1, y1, x2, y2] = [a.x + width, a.y + 29, b.x, b.y + 29];
				const middle = (x1 + x2) / 2;
				lines.push(`<path d="M${x1} ${y1} C${middle} ${y1} ${middle} ${y2} ${x2} ${y2}"/>`);
				if (main.length > 1) {
					const text = byName[from].type.endsWith('.if')
						? ['yes', 'no'][index]
						: ['success', 'error'][index];
					const top = index === 0 ? Math.min(y1, y2) - 8 : Math.max(y1, y2) - 14;
					labels.push(
						`<span class="label" style="left:${middle - 22}px;top:${top}px">${text}</span>`,
					);
				}
			}
		}
	}
	const boxes = nodes.map((node) => {
		const { x, y } = place(node);
		const own = node.type.startsWith('n8n-nodes-nova-poshta.');
		const start = /Trigger$|\.webhook$/.test(node.type);
		return `<div class="node ${own ? 'own' : ''} ${start ? 'start' : ''}" style="left:${x}px;top:${y}px;width:${width}px">
			${own ? `<img src="data:image/svg+xml;base64,${icon}">` : ''}<span>${escape(node.name)}</span></div>`;
	});
	const height = (rows.length - 1) * 44 + 60;
	return `<section><h2>${escape(workflow.name.replace('Nova Poshta: ', ''))}</h2>
		<div class="flow" style="height:${height}px">
		<svg fill="none" stroke="#8d95a3" stroke-width="2">${lines.join('')}</svg>
		${boxes.join('')}${labels.join('')}</div></section>`;
}

function shoot(name, height, body) {
	const folder = mkdtempSync(path.join(tmpdir(), 'nova-poshta-pictures-'));
	try {
		const page = path.join(folder, 'page.html');
		writeFileSync(page, `<!doctype html><meta charset="utf-8"><style>${STYLE}</style>${body}`);
		const result = spawnSync(
			chrome,
			[
				'--headless',
				'--disable-gpu',
				'--no-first-run',
				'--hide-scrollbars',
				`--user-data-dir=${path.join(folder, 'profile')}`,
				`--window-size=1200,${height}`,
				`--screenshot=${path.join(docs, name)}`,
				pathToFileURL(page).href,
			],
			{ timeout: 60_000, windowsHide: true },
		);
		if (result.error) throw result.error;
		if (result.status !== 0) throw new Error(`The browser ended with ${result.status}`);
	} finally {
		rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	}
}

const show = (title, value, isBad = false) =>
	`<section><h2>${escape(title)}</h2><pre class="${isBad ? 'bad' : ''}">${escape(JSON.stringify(value, null, 2))}</pre></section>`;

const api = await startStandIn();
try {
	const run = async (parameters, options) =>
		(await execute(api.credentials, parameters, options))[0];
	await api.fail('InternetDocumentGeneral.save', 'lost');
	const { json: waybill } = await run(order({ orderReference: '1042' }));
	await api.track(waybill.number, '7');
	const { json: status } = await run({
		resource: 'tracking',
		operation: 'getStatus',
		trackingNumbers: waybill.number,
		simplify: true,
		options: {},
	});
	const { json: refusal } = await run(
		order({ orderReference: '1043', recipientPhone: '+38 067 123', weight: 0 }),
		{ continueOnFail: true },
	);
	const pick = (value, ...keys) => Object.fromEntries(keys.map((key) => [key, value[key]]));
	shoot(
		'results.png',
		Number(process.env.RESULTS_HEIGHT ?? 850),
		show(
			'Create a waybill: the answer was lost, the waybill was found and not created twice',
			pick(waybill, 'number', 'orderReference', 'cost', 'alreadyExisted', 'foundAfterLostAnswer'),
		) +
			show(
				'Get status',
				pick(
					status,
					'number',
					'state',
					'statusCode',
					'status',
					'isFinal',
					'city',
					'orderReference',
				),
			) +
			show('An order with mistakes, with "Continue on error"', refusal, true),
	);
} finally {
	await api.stop();
}
shoot(
	'workflows.png',
	Number(process.env.WORKFLOWS_HEIGHT ?? 1050),
	['order-to-waybill', 'parcel-arrived', 'uncollected-reminder', 'daily-report', 'evening-registry']
		.map(drawFlow)
		.join(''),
);
