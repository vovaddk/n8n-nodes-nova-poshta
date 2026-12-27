// Installs the packed package in a real n8n and runs the ready workflows against the stand-in.
// Needs Docker. Run "npm run build" first.
//
//   npm run test:e2e
//   N8N_IMAGE=n8nio/n8n:3.7.6 npm run test:e2e
//
// The containers, the volume and the network have a prefix of their own and are removed at the
// end. E2E_KEEP=1 leaves them for a look at the logs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONTACT, KEY, SENDER } from '../mock/data.mjs';
import { HEADER, NOVA_POSHTA, prepareWorkflow } from './prepare-workflow.mjs';

const IMAGE = process.env.N8N_IMAGE ?? 'n8nio/n8n:2.50.20';
const NAME = 'nova-poshta-e2e';
const N8N_PORT = Number(process.env.E2E_N8N_PORT ?? 5695);
const MOCK_PORT = Number(process.env.E2E_MOCK_PORT ?? 5696);
const N8N = `http://127.0.0.1:${N8N_PORT}`;
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const root = fileURLToPath(new URL('../', import.meta.url));
const work = path.join(root, '.e2e');
const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const HEADER_VALUE = 'order-header-value';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const step = (text) => console.log(`\n▸ ${text}`);

function run(file, args, { check = true } = {}) {
	const result = spawnSync(file, args, {
		encoding: 'utf8',
		cwd: root,
		maxBuffer: 256 * 1024 * 1024,
		shell: file === 'npm' && process.platform === 'win32',
	});
	if (result.error) throw result.error;
	if (check && result.status !== 0) {
		throw new Error(
			`${file} ${args.slice(0, 4).join(' ')} ended with ${result.status}\n${result.stdout}${result.stderr}`,
		);
	}
	return result.stdout;
}
const docker = (...args) => run('docker', args);
const inN8n = (script) => docker('exec', `${NAME}-n8n`, 'sh', '-c', script);

async function until(what, check, timeoutMs = 60_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const result = await check().catch(() => undefined);
		if (result) return result;
		await sleep(1000);
	}
	throw new Error(`Timed out: ${what}`);
}

const post = async (url, body, headers = {}) =>
	await fetch(url, {
		method: 'POST',
		headers: { 'content-type': 'application/json', ...headers },
		body: JSON.stringify(body),
	});
const state = async () => await (await fetch(`${MOCK}/_state`)).json();
const isReady = async () => (await fetch(`${N8N}/healthz/readiness`)).ok;

const order = (id, more = {}) => ({
	id,
	customer: { firstName: 'Олена', lastName: 'Приклад', phone: '+38 067 123 45 67' },
	delivery: { city: 'Львів', branch: 'Відділення №2: вул. Прикладна, 2' },
	weight: 1.2,
	length: 30,
	width: 20,
	height: 10,
	total: 900,
	cashOnDelivery: 900,
	...more,
});
async function placeOrder(id, more) {
	const response = await post(`${N8N}/webhook/nova-poshta-order`, order(id, more), {
		'x-order-key': HEADER_VALUE,
	});
	return { status: response.status, body: await response.json() };
}

function clean() {
	for (const name of ['n8n', 'mock'])
		run('docker', ['rm', '-f', `${NAME}-${name}`], { check: false });
	run('docker', ['volume', 'rm', '-f', `${NAME}-data`], { check: false });
	run('docker', ['network', 'rm', NAME], { check: false });
}

/** Changes that make a workflow start soon instead of once a day. */
function hurry(workflow) {
	for (const node of workflow.nodes) {
		if (node.type.endsWith('.scheduleTrigger')) {
			node.parameters = { rule: { interval: [{ field: 'seconds', secondsInterval: 20 }] } };
		}
		if (node.parameters.pollTimes) node.parameters.pollTimes = { item: [{ mode: 'everyMinute' }] };
	}
	return workflow;
}

const FILES = {
	'order-to-waybill': 'npOrderToWaybill',
	'parcel-arrived': 'npParcelArrived',
	'uncollected-reminder': 'npUncollected',
	'daily-report': 'npDailyReport',
	'evening-registry': 'npEveningRegistry',
	'ai-assistant': 'npAiAssistant',
};

function prepareFiles() {
	rmSync(work, { recursive: true, force: true });
	mkdirSync(path.join(work, 'workflows'), { recursive: true });
	run('npm', ['pack', '--ignore-scripts', '--pack-destination', '.e2e', '--silent']);
	for (const name of Object.keys(FILES)) {
		const workflow = hurry(
			prepareWorkflow(name, {
				notifyUrl: 'http://mock:8080/_notify',
				sender: SENDER,
				contact: CONTACT,
			}),
		);
		writeFileSync(path.join(work, 'workflows', `${name}.json`), JSON.stringify(workflow));
	}
	const credentials = [
		{
			...NOVA_POSHTA,
			type: 'novaPoshtaApi',
			data: { apiKey: KEY, apiUrl: 'http://mock:8080/v2.0/json/', printUrl: 'http://mock:8080' },
		},
		{ ...HEADER, type: 'httpHeaderAuth', data: { name: 'x-order-key', value: HEADER_VALUE } },
	];
	writeFileSync(path.join(work, 'credentials.json'), JSON.stringify(credentials));
	// The user inside the container is another one.
	chmodSync(work, 0o755);
}

function startContainers() {
	docker('network', 'create', NAME);
	docker('volume', 'create', `${NAME}-data`);
	docker(
		...['run', '-d', '--name', `${NAME}-mock`, '--network', NAME, '--network-alias', 'mock'],
		...['-p', `127.0.0.1:${MOCK_PORT}:8080`, '-e', 'PORT=8080', '-e', 'HOST=0.0.0.0'],
		...['-v', `${path.join(root, 'mock')}:/mock:ro`, '--entrypoint', 'node', IMAGE],
		'/mock/server.mjs',
	);
	docker(
		...['create', '--name', `${NAME}-n8n`, '--network', NAME],
		...['-p', `127.0.0.1:${N8N_PORT}:5678`, '-v', `${NAME}-data:/home/node/.n8n`],
		...['-v', `${work}:/e2e:ro`],
		...['-e', 'N8N_DIAGNOSTICS_ENABLED=false', '-e', 'N8N_VERSION_NOTIFICATIONS_ENABLED=false'],
		...['-e', 'N8N_LOG_LEVEL=debug', '-e', 'GENERIC_TIMEZONE=Europe/Kiev'],
		...['-e', 'N8N_UNVERIFIED_PACKAGES_ENABLED=true', '-e', 'N8N_SSRF_PROTECTION_ENABLED=false'],
		IMAGE,
	);
}

/**
 * The same steps as in the installation from the n8n screen: unpack into the folder of community
 * nodes, drop the development part of package.json, install dependencies without scripts. Only
 * the download is left out, because the package is not published. A check against the npm registry
 * cannot be passed before that.
 */
function installPackage() {
	const tarball = `${manifest.name}-${manifest.version}.tgz`;
	const target = `/home/node/.n8n/nodes/node_modules/${manifest.name}`;
	const strip =
		'const f="package.json",fs=require("fs"),{devDependencies,peerDependencies,optionalDependencies,...p}=JSON.parse(fs.readFileSync(f));fs.writeFileSync(f,JSON.stringify(p,null,2))';
	const script = [
		`mkdir -p ${target}`,
		`tar -xzf /e2e/${tarball} -C ${target} --strip-components=1`,
		`cd ${target}`,
		`node -e '${strip}'`,
		'npm install --audit=false --fund=false --bin-links=false --install-strategy=shallow --ignore-scripts=true --package-lock=false',
	].join(' && ');
	docker(
		...['run', '--rm', '-v', `${NAME}-data:/home/node/.n8n`, '-v', `${work}:/e2e:ro`],
		...['--entrypoint', 'sh', IMAGE, '-c', script],
	);
}

async function restart(ids) {
	inN8n(ids.map((id) => `n8n publish:workflow --id=${id}`).join(' && '));
	docker('restart', `${NAME}-n8n`);
	await sleep(3000);
	await until('n8n is ready', isReady, 180_000);
}

const statusRequests = async () =>
	(await state()).log.filter(({ method }) => method.endsWith('.getStatusDocuments')).length;

async function main() {
	step(`Preparing the package and the workflows for ${IMAGE}`);
	clean();
	prepareFiles();
	startContainers();
	installPackage();
	docker('start', `${NAME}-n8n`);
	await until('the stand-in is ready', async () => (await fetch(`${MOCK}/health`)).ok);
	await until('n8n is ready', isReady, 240_000);

	step('n8n loads the nodes and makes a tool for AI agents');
	inN8n('N8N_RUNNERS_BROKER_PORT=5681 n8n export:nodes --output=/tmp/nodes.json');
	const types = JSON.parse(inN8n('cat /tmp/nodes.json')).map(({ name }) => name);
	for (const name of ['novaPoshta', 'novaPoshtaTrigger', 'novaPoshtaTool']) {
		assert.ok(types.includes(`${manifest.name}.${name}`), `${name} is not loaded`);
	}
	inN8n('n8n import:credentials --input=/e2e/credentials.json');
	inN8n('n8n import:workflow --separate --input=/e2e/workflows');

	step('An order becomes a waybill with a label');
	await restart([FILES['order-to-waybill']]);
	// n8n reports that it is ready a moment before it starts the workflows.
	const noHeader = await until('the webhook is registered', async () => {
		const response = await post(`${N8N}/webhook/nova-poshta-order`, order('0'));
		return response.status !== 404 && response;
	});
	assert.equal(noHeader.status, 403);
	const first = await until('the webhook answers', async () => {
		const answer = await placeOrder('1');
		return answer.status === 200 && answer;
	});
	assert.match(first.body.number, /^\d{14}$/);
	assert.equal(first.body.label, `${first.body.number}.pdf`);

	step('The same order again, a lost answer, a wrong order');
	const again = await placeOrder('1');
	assert.deepEqual([again.body.number, again.body.alreadyExisted], [first.body.number, true]);
	await post(`${MOCK}/_control`, { method: 'InternetDocumentGeneral.save', mode: 'lost' });
	const second = await placeOrder('2');
	assert.equal(second.status, 200, JSON.stringify(second.body));
	const wrong = await placeOrder('3', { weight: 0 });
	assert.equal(wrong.status, 422);
	assert.match(wrong.body.error, /weight/);
	const twice = await Promise.all([placeOrder('4'), placeOrder('4')]);
	assert.equal(twice[0].body.number, twice[1].body.number);
	assert.deepEqual(
		(await state()).waybills.map((row) => row.InfoRegClientBarcodes),
		['1', '2', '4'],
	);

	step('The trigger reports an arrival once, also after a restart of n8n');
	await restart([FILES['parcel-arrived']]);
	// The restart emptied the memory of the node, so now only the list knows about the waybill.
	const fromList = await until('the webhook answers after the restart', async () => {
		const answer = await placeOrder('1');
		return answer.status === 200 && answer;
	});
	assert.deepEqual([fromList.body.number, fromList.body.alreadyExisted], [first.body.number, true]);
	const before = await statusRequests();
	await until('three checks', async () => (await statusRequests()) >= before + 3, 280_000);
	await post(`${MOCK}/_track`, { number: first.body.number, code: '7', arrivedDaysAgo: 4 });
	const messages = async () => (await state()).messages;
	await until('the message about the arrival', async () => (await messages()).length > 0, 130_000);
	docker('restart', `${NAME}-n8n`);
	await sleep(3000);
	await until('n8n is ready', isReady, 180_000);
	const afterRestart = await statusRequests();
	await until('two more checks', async () => (await statusRequests()) >= afterRestart + 2, 200_000);
	assert.equal((await messages()).length, 1, JSON.stringify(await messages()));
	assert.match(
		(await messages())[0],
		new RegExp(`Order 1: parcel ${first.body.number} is waiting`),
	);

	step('The scheduled workflows: reminder, report, registry');
	await restart(
		['uncollected-reminder', 'daily-report', 'evening-registry'].map((name) => FILES[name]),
	);
	await until(
		'the reminder and the report',
		async () => {
			const all = await messages();
			return (
				all.some((text) => text.includes('has been waiting since')) &&
				all.some((text) => text.includes('atBranch: 1') && text.includes('created: 2'))
			);
		},
		120_000,
	);
	const { registries } = await until(
		'the registry is made and printed',
		async () => {
			const now = await state();
			return now.registries.some(({ Printed }) => Printed === '1') && now;
		},
		120_000,
	);
	assert.equal(registries.length, 1);

	step('The key is nowhere: not in the log, not in the database');
	const logs = spawnSync('docker', ['logs', `${NAME}-n8n`], {
		encoding: 'utf8',
		maxBuffer: 256 * 1024 * 1024,
	});
	assert.ok(logs.stdout.length > 0);
	assert.ok(!(logs.stdout + logs.stderr).includes(KEY), 'the key is in the log');
	// The package itself has the key of the stand-in in its README, so its folder is left out.
	const filesWith = (text) =>
		inN8n(
			`find /home/node/.n8n -name node_modules -prune -o -type f -exec grep -laF -e '${text}' {} + || true`,
		).trim();
	assert.equal(filesWith(KEY), '');
	assert.notEqual(filesWith(first.body.number), '', 'the search itself does not work');

	console.log(`\n✔ All checks passed on ${IMAGE}`);
}

try {
	await main();
} catch (problem) {
	console.error(`\n✖ ${problem.stack}`);
	const logs = spawnSync('docker', ['logs', '--tail', '150', `${NAME}-n8n`], { encoding: 'utf8' });
	console.error(`\n--- n8n log\n${logs.stdout}${logs.stderr}`);
	const now = await state().catch(() => undefined);
	if (now) console.error(`--- stand-in\n${JSON.stringify({ ...now, log: now.log.slice(-30) })}`);
	process.exitCode = 1;
} finally {
	if (!process.env.E2E_KEEP) {
		clean();
		rmSync(work, { recursive: true, force: true });
	}
}
