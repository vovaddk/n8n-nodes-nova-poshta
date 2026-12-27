import { createHash } from 'node:crypto';
import {
	NodeOperationError,
	sleep,
	type IDataObject,
	type IExecuteFunctions,
	type IHttpRequestOptions,
	type ILoadOptionsFunctions,
	type IN8nHttpFullResponse,
	type IPollFunctions,
} from 'n8n-workflow';
import { readAnswer, readFailure, type Outcome } from './envelope';

export type NodeContext = IExecuteFunctions | ILoadOptionsFunctions | IPollFunctions;

const CREDENTIAL = 'novaPoshtaApi';
const TIMEOUT_MS = 30_000;
const PRINT_TIMEOUT_MS = 60_000;
const ATTEMPTS = 4;
const MAX_WAIT_MS = 20_000;

/** The least time between two requests with one key, shared by all workflows of this process. */
const SPACING_MS = 200;
const nextSlot = new Map<string, number>();
/** With less time than this a request is not worth sending. */
const LEAST_TIME_MS = 2_000;

/** Gives false, without waiting, when the turn comes too late. */
async function waitForSlot(account: string, deadline = Infinity): Promise<boolean> {
	const now = Date.now();
	for (const [key, time] of nextSlot) if (time < now - 60_000) nextSlot.delete(key);
	const start = Math.max(now, nextSlot.get(account) ?? 0);
	if (start + LEAST_TIME_MS > deadline) return false;
	nextSlot.set(account, start + SPACING_MS);
	if (start > now) await sleep(start - now);
	return true;
}

/** Everyone who uses the same key waits, because the limit of Nova Poshta is per key. */
function holdAccount(account: string, ms: number): void {
	nextSlot.set(account, Math.max(nextSlot.get(account) ?? 0, Date.now() + ms));
}

interface Connection {
	apiUrl: string;
	printUrl: string;
	/** A fingerprint of the key. It tells accounts apart without keeping the key. */
	account: string;
	read: (status: number, body: unknown, retryAfterMs?: number) => Outcome;
}

/** Tells accounts apart: two credentials can hold the same key. */
export const accountOf = async (context: NodeContext): Promise<string> =>
	(await connect(context)).account;

/** The key stays inside the function returned as `read`, which hides it in the texts it reads. */
async function connect(context: NodeContext): Promise<Connection> {
	const { apiKey, apiUrl, printUrl } = await context.getCredentials(CREDENTIAL);
	const secret = String(apiKey ?? '').trim();
	if (!secret) {
		throw new NodeOperationError(context.getNode(), 'The API key in the credential is empty', {
			description: 'Open the Nova Poshta credential and paste the key from the business cabinet.',
		});
	}
	return {
		apiUrl: String(apiUrl ?? '').trim() || 'https://api.novaposhta.ua/v2.0/json/',
		printUrl: (String(printUrl ?? '').trim() || 'https://my.novaposhta.ua').replace(/\/+$/, ''),
		account: createHash('sha256').update(secret).digest('hex').slice(0, 16),
		read: (status, body, retryAfterMs) => readAnswer(status, body, secret, retryAfterMs),
	};
}

function retryAfter(response: IN8nHttpFullResponse): number | undefined {
	const seconds = Number(response.headers?.['retry-after']);
	return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
}

async function send(
	context: NodeContext,
	options: IHttpRequestOptions,
): Promise<IN8nHttpFullResponse | { failure: unknown }> {
	try {
		return (await context.helpers.httpRequestWithAuthentication.call(context, CREDENTIAL, {
			...options,
			returnFullResponse: true,
			ignoreHttpStatusErrors: true,
			// A redirect would carry the key to another address.
			disableFollowRedirect: true,
		})) as IN8nHttpFullResponse;
	} catch (failure) {
		return { failure };
	}
}

/** Follows the redirect of a large directory to its cached file, without the key. */
async function readCachedFile(
	context: NodeContext,
	location: unknown,
	apiUrl: string,
): Promise<IN8nHttpFullResponse | { failure: unknown }> {
	try {
		const target = new URL(String(location), apiUrl);
		const sameHost = target.host === new URL(apiUrl).host;
		const official = target.protocol === 'https:' && /(^|\.)novaposhta\.ua$/.test(target.hostname);
		if (!sameHost && !official) return { failure: undefined };
		return (await context.helpers.httpRequest({
			method: 'GET',
			url: target.toString(),
			timeout: TIMEOUT_MS,
			returnFullResponse: true,
			ignoreHttpStatusErrors: true,
			disableFollowRedirect: true,
		})) as IN8nHttpFullResponse;
	} catch (failure) {
		return { failure };
	}
}

export interface CallOptions {
	/**
	 * `read`: sent again after any temporary condition.
	 * `repeat`: the same, for a change that does no harm when it is made twice.
	 * `once`: sent again only when it is certain that Nova Poshta did not process it.
	 */
	mode?: 'read' | 'repeat' | 'once';
	attempts?: number;
	timeoutMs?: number;
	/** The moment by which everything has to be over, waiting included. */
	deadline?: number;
}

/** One call of the JSON API. Never throws for an answer of Nova Poshta: the caller gets an outcome. */
export async function call(
	context: NodeContext,
	modelName: string,
	calledMethod: string,
	methodProperties: IDataObject,
	{ mode = 'read', attempts = ATTEMPTS, timeoutMs = TIMEOUT_MS, deadline }: CallOptions = {},
): Promise<Outcome> {
	const { apiUrl, account, read } = await connect(context);
	let outcome: Outcome = { kind: 'notDone', reason: 'There was no time left to ask Nova Poshta' };
	let lostAnswer = false;

	for (let attempt = 1; attempt <= attempts; attempt++) {
		if (!(await waitForSlot(account, deadline))) break;
		let response = await send(context, {
			method: 'POST',
			url: apiUrl,
			body: { modelName, calledMethod, methodProperties },
			json: true,
			timeout: deadline ? Math.min(timeoutMs, deadline - Date.now()) : timeoutMs,
		});
		if (
			mode === 'read' &&
			'statusCode' in response &&
			response.statusCode >= 301 &&
			response.statusCode <= 308
		) {
			response = await readCachedFile(context, response.headers?.location, apiUrl);
		}
		outcome =
			'failure' in response
				? readFailure(response.failure)
				: read(response.statusCode, response.body, retryAfter(response));

		lostAnswer ||= outcome.kind === 'unknown';
		const mayRepeat = outcome.kind === 'notDone' || (outcome.kind === 'unknown' && mode !== 'once');
		if (!mayRepeat || attempt === attempts) break;

		const asked = outcome.kind === 'notDone' ? outcome.retryAfterMs : undefined;
		holdAccount(account, Math.min(asked ?? 500 * 3 ** (attempt - 1), MAX_WAIT_MS));
	}
	if (mode !== 'read' && lostAnswer) {
		// The last answer is about the last attempt only. An earlier one may have done the work.
		if (outcome.kind === 'notDone') {
			return { kind: 'unknown', reason: outcome.reason, networkCode: outcome.networkCode };
		}
		if (outcome.kind === 'refused') return { ...outcome, afterLostAnswer: true };
	}
	return outcome;
}

/** Turns an outcome that is not a success into the error that n8n shows. */
export function outcomeError(
	context: NodeContext,
	outcome: Exclude<Outcome, { kind: 'ok' }>,
	mode: CallOptions['mode'] = 'read',
): NodeOperationError {
	if (outcome.kind === 'refused') {
		return new NodeOperationError(context.getNode(), `Nova Poshta: ${outcome.message}`, {
			description: outcome.afterLostAnswer
				? `${outcome.advice} An earlier attempt got no answer and may have made the change.`
				: outcome.advice,
		});
	}
	const uncertain = outcome.kind === 'unknown' && mode !== 'read';
	const advice = uncertain
		? 'The change may have been made. Check the business cabinet before you repeat it.'
		: 'No waybill was created or changed. Run the node again later.';
	return new NodeOperationError(context.getNode(), outcome.reason, {
		// n8n replaces a message that has such a code in it, so the code goes here.
		description: outcome.networkCode ? `${advice} Network code: ${outcome.networkCode}.` : advice,
	});
}

/** For calls where anything but a success ends the work on the item. */
export async function callOrThrow(
	context: NodeContext,
	modelName: string,
	calledMethod: string,
	methodProperties: IDataObject,
	options: CallOptions = {},
): Promise<{ data: IDataObject[]; warnings: string[]; totalCount?: number }> {
	const outcome = await call(context, modelName, calledMethod, methodProperties, options);
	if (outcome.kind !== 'ok') throw outcomeError(context, outcome, options.mode);
	return outcome;
}

/** Reads a paged list until it ends or `limit` rows are collected. */
export async function readPages(
	context: NodeContext,
	modelName: string,
	calledMethod: string,
	methodProperties: IDataObject,
	{ limit = Infinity, pageSize, maxPages = 200, keep, ...patience }: ReadPagesOptions,
): Promise<Pages> {
	const rows: IDataObject[] = [];
	const refs = new Set<unknown>();
	let received = 0;
	for (let page = 1; page <= maxPages; page++) {
		const { data, totalCount } = await callOrThrow(
			context,
			modelName,
			calledMethod,
			{
				...methodProperties,
				Page: String(page),
				...(pageSize ? { Limit: String(pageSize) } : {}),
			},
			patience,
		);
		// A row comes twice when the list grows while it is read, or when the method knows no pages.
		const fresh = data.filter(({ Ref }) => {
			if (!Ref) return true;
			if (refs.has(Ref)) return false;
			refs.add(Ref);
			return true;
		});
		received += fresh.length;
		rows.push(...(keep ? fresh.filter(keep) : fresh));
		if (rows.length >= limit) return { rows: rows.slice(0, limit), received, complete: false };
		// The size of a page is not documented for every list, so a page without anything new is the only sure end.
		const reachedTotal = totalCount !== undefined && totalCount > 0 && received >= totalCount;
		const lastPage = pageSize !== undefined && data.length < pageSize;
		if (fresh.length === 0 || reachedTotal || lastPage) return { rows, received, complete: true };
	}
	return { rows, received, complete: false };
}

export interface Pages {
	rows: IDataObject[];
	/** Rows that came, with the ones that `keep` left out. */
	received: number;
	/** False when the list was not read to its end. */
	complete: boolean;
}

/** How long to try. A trigger has less time than a node in a workflow. */
export type Patience = Pick<CallOptions, 'attempts' | 'timeoutMs' | 'deadline'>;

interface ReadPagesOptions extends Patience {
	limit?: number;
	/** Sent as `Limit` for the methods that accept it. */
	pageSize?: number;
	maxPages?: number;
	keep?: (row: IDataObject) => boolean;
}

export interface PrintedFile {
	content: Buffer;
	contentType: string;
}

/** Downloads a label, waybill or registry. `path` has the mark `{apiKey}` where the key goes. */
export async function download(context: NodeContext, path: string): Promise<PrintedFile> {
	const { printUrl, account } = await connect(context);
	let reason = '';
	for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
		await waitForSlot(account);
		const response = await send(context, {
			method: 'GET',
			url: `${printUrl}${path}`,
			encoding: 'arraybuffer',
			timeout: PRINT_TIMEOUT_MS,
		});
		if ('statusCode' in response) {
			const content = Buffer.from(response.body as unknown as ArrayBuffer);
			if (response.statusCode === 200 && content.subarray(0, 5).toString('latin1') === '%PDF-') {
				return { content, contentType: 'application/pdf' };
			}
			reason =
				response.statusCode === 200
					? 'Nova Poshta sent a page instead of a PDF file'
					: `Nova Poshta answered with HTTP ${response.statusCode}`;
			const temporary = response.statusCode === 429 || response.statusCode >= 500;
			if (!temporary) break;
		} else {
			const failed = readFailure(response.failure);
			reason = 'reason' in failed ? failed.reason : '';
		}
		if (attempt < ATTEMPTS) holdAccount(account, 500 * 3 ** (attempt - 1));
	}
	throw new NodeOperationError(context.getNode(), `The file was not downloaded: ${reason}`, {
		description:
			'Check that the number exists in this account and that the API key is valid. The print pages do not say what exactly is wrong.',
	});
}
