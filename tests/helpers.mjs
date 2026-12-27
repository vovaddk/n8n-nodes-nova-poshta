// Runs the built nodes the way n8n does, against the stand-in, without n8n itself. Requests go
// through the real `authenticate` of the credential and over real HTTP.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { createStandIn } from '../mock/server.mjs';
import { CONTACT, KEY, SENDER } from '../mock/data.mjs';

const require = createRequire(import.meta.url);

// The nodes wait between requests and before repeating one. Here their clock runs faster, so the
// tests go through the same pauses in a fraction of the time.
const SPEED = 20;
const started = Date.now();
let skipped = 0;
const realNow = Date.now;
const realTimeout = globalThis.setTimeout;
Date.now = () => started + skipped + (realNow() - started) * SPEED;
/** The clock of the nodes. */
export const now = () => Date.now();
/** Moves it ahead. */
export const later = (minutes) => (skipped += minutes * 60_000);
globalThis.setTimeout = (work, ms = 0, ...rest) => realTimeout(work, ms / SPEED, ...rest);
const { NovaPoshta } = require('../dist/nodes/NovaPoshta/NovaPoshta.node.js');
const { NovaPoshtaTrigger } = require('../dist/nodes/NovaPoshta/NovaPoshtaTrigger.node.js');
const { NovaPoshtaApi } = require('../dist/credentials/NovaPoshtaApi.credentials.js');
export const load = (path) => require(`../dist/nodes/NovaPoshta/${path}`);

export { CONTACT, KEY, SENDER, NovaPoshta, NovaPoshtaApi, NovaPoshtaTrigger };

export async function startStandIn() {
	const standIn = createStandIn();
	await new Promise((resolve) => standIn.server.listen(0, '127.0.0.1', resolve));
	const url = `http://127.0.0.1:${standIn.server.address().port}`;
	const post = async (path, body = {}) =>
		await fetch(url + path, { method: 'POST', body: JSON.stringify(body) });
	return {
		url,
		credentials: { apiKey: KEY, apiUrl: `${url}/v2.0/json/`, printUrl: url },
		reset() {
			// The nodes remember their last requests for some minutes.
			later(5);
			return post('/_reset');
		},
		fail: (method, mode, times = 1) => post('/_control', { method, mode, times }),
		freezeList: (freezeList) => post('/_control', { freezeList }),
		deleteAfterList: (number) => post('/_control', { deleteAfterList: number }),
		listDelay: (reads) => post('/_control', { listDelay: reads }),
		track: (number, code, more = {}) => post('/_track', { number, code, ...more }),
		state: async () => await (await fetch(`${url}/_state`)).json(),
		stop: () =>
			new Promise((resolve) => {
				standIn.server.closeAllConnections();
				standIn.server.close(resolve);
			}),
	};
}

/** A failed request as n8n reports it: wrapped, with the whole request attached. */
function networkFailure(cause, options) {
	const failure = new Error(`request to ${options.url} failed`);
	failure.cause = cause.cause ?? cause;
	failure.config = options;
	return failure;
}

async function request(options) {
	// A test with a wrong setup must never reach the real Nova Poshta.
	if (new URL(options.url).hostname !== '127.0.0.1') {
		throw new Error(`Tests must not send requests to ${options.url}`);
	}
	const init = {
		method: options.method ?? 'GET',
		redirect: options.disableFollowRedirect ? 'manual' : 'follow',
		signal: AbortSignal.timeout(options.timeout ?? 5000),
	};
	if (options.body !== undefined && init.method !== 'GET') {
		init.body = JSON.stringify(options.body);
		init.headers = { 'content-type': 'application/json' };
	}
	let response;
	let content;
	try {
		response = await fetch(options.url, init);
		content = Buffer.from(await response.arrayBuffer());
	} catch (cause) {
		throw networkFailure(cause, options);
	}
	let body = content;
	if (options.encoding !== 'arraybuffer') {
		body = content.toString('utf8');
		try {
			body = JSON.parse(body);
		} catch {
			// The answer stays as text.
		}
	}
	return {
		statusCode: response.status,
		headers: Object.fromEntries(response.headers),
		body,
	};
}

function defaults(node, params) {
	const { properties } = node.description;
	return (name) => {
		const fits = properties.filter((property) => {
			const show = property.displayOptions?.show ?? {};
			return (
				property.name === name &&
				Object.entries(show).every(([key, values]) => {
					const own = params[key] ?? properties.find((other) => other.name === key)?.default;
					return values.includes(own);
				})
			);
		});
		return fits[0]?.default;
	};
}

const node = (type) => ({
	id: 'node-1',
	name: 'Nova Poshta',
	type,
	typeVersion: 1,
	position: [0, 0],
	parameters: {},
	credentials: { novaPoshtaApi: { id: 'credential-1', name: 'Nova Poshta' } },
});

function baseContext(credentials) {
	const logs = [];
	return {
		logs,
		getNode: () => node('n8n-nodes-nova-poshta.novaPoshta'),
		getCredentials: async () => ({ ...credentials }),
		logger: { warn: (text) => logs.push(text), debug() {}, info() {}, error() {} },
		helpers: {
			httpRequest: request,
			async httpRequestWithAuthentication(_type, options) {
				return await request(await new NovaPoshtaApi().authenticate({ ...credentials }, options));
			},
			prepareBinaryData: async (content, fileName, mimeType) => ({
				data: content.toString('base64'),
				fileName,
				mimeType,
			}),
			returnJsonArray: (rows) => rows.map((json) => ({ json })),
		},
	};
}

/** `params` is one object for all items, or a list with one object per item. */
export async function execute(
	credentials,
	params,
	{ items = 1, continueOnFail = false, credentialId = 'credential-1' } = {},
) {
	const nodeType = new NovaPoshta();
	const perItem = Array.isArray(params) ? params : Array.from({ length: items }, () => params);
	const context = {
		...baseContext(credentials),
		getNode() {
			const own = node('n8n-nodes-nova-poshta.novaPoshta');
			own.credentials.novaPoshtaApi.id = credentialId;
			return own;
		},
		getInputData: () => perItem.map((_, index) => ({ json: { index } })),
		continueOnFail: () => continueOnFail,
		getNodeParameter(name, index, fallback) {
			const own = perItem[index];
			return own[name] ?? defaults(nodeType, own)(name) ?? fallback;
		},
	};
	const [output] = await nodeType.execute.call(context);
	return output;
}

export async function search(credentials, method, { filter, token, params = {} } = {}) {
	const nodeType = new NovaPoshta();
	const context = {
		...baseContext(credentials),
		getCurrentNodeParameter: (name) => params[name],
	};
	return await nodeType.methods.listSearch[method].call(context, filter, token);
}

/** A published trigger: the memory lives between the checks. */
export function publishTrigger(credentials, params, memory = {}) {
	const nodeType = new NovaPoshtaTrigger();
	const context = {
		...baseContext(credentials),
		getMode: () => params.mode ?? 'trigger',
		getNodeParameter: (name, fallback) =>
			params[name] ?? defaults(nodeType, params)(name) ?? fallback,
		getWorkflowStaticData: () => memory,
	};
	return {
		memory,
		logs: context.logs,
		async check() {
			const output = await nodeType.poll.call(context);
			return output ? output[0].map(({ json }) => json) : null;
		},
	};
}

/** An address where nothing listens. */
export async function closedAddress() {
	const server = createServer();
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address();
	await new Promise((resolve) => server.close(resolve));
	return `http://127.0.0.1:${port}/v2.0/json/`;
}

export const byName = (value) => ({ mode: 'name', value });
export const byNumber = (value) => ({ mode: 'number', value });
export const byId = (value) => ({ mode: 'id', value });

/** A complete, valid waybill. Tests change what they are about. */
export const order = (more = {}) => ({
	resource: 'waybill',
	operation: 'create',
	orderReference: '1042',
	sender: byId(SENDER),
	senderContact: byId(CONTACT),
	senderCity: byName('Київ'),
	senderBranch: byNumber('1'),
	recipientCity: byName('Львів'),
	recipientBranch: byNumber('2'),
	recipientFirstName: 'Олена',
	recipientLastName: 'Приклад',
	recipientPhone: '067 123-45-67',
	description: 'Книги',
	weight: 1.5,
	length: 30,
	width: 20,
	height: 10,
	declaredValue: 500,
	...more,
});
