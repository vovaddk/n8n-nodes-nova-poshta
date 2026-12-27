import type { IDataObject } from 'n8n-workflow';
import { adviceFor } from './advice';
import { redact } from './redact';

/** The one thing every caller has to know after a request: did it change anything, or may it have? */
export type Outcome =
	/** Nova Poshta did what was asked. */
	| { kind: 'ok'; data: IDataObject[]; warnings: string[]; totalCount?: number }
	/** A clear "no". Nothing was changed, and repeating the same request will not help. */
	| Refusal
	/** The request did not reach Nova Poshta or was turned away by its rate limit. Safe to repeat. */
	| { kind: 'notDone'; reason: string; retryAfterMs?: number; networkCode?: string }
	/** No usable answer. The change may have been made. */
	| { kind: 'unknown'; reason: string; networkCode?: string };

export interface Refusal {
	kind: 'refused';
	message: string;
	advice: string;
	codes: string[];
	/** An earlier attempt of the same change got no answer. */
	afterLostAnswer?: boolean;
}

/** Lists in the answers arrive as arrays, as objects with numbered keys, or as a single string. */
export function toStrings(value: unknown): string[] {
	if (value === null || value === undefined || value === '') return [];
	if (Array.isArray(value)) return value.flatMap(toStrings);
	if (typeof value === 'object') return Object.values(value as IDataObject).flatMap(toStrings);
	return [String(value)];
}

export function toRows(value: unknown): IDataObject[] {
	if (Array.isArray(value)) return value.flatMap(toRows);
	return value !== null && typeof value === 'object' ? [value as IDataObject] : [];
}

const RATE_LIMIT = /too?\s+many\s+requests/i;
const UNAVAILABLE = /service (is )?(temporarily )?unavailable|internal (server )?error/i;
const UNAVAILABLE_CODE = '20000100016';

function parse(body: unknown): unknown {
	if (typeof body !== 'string') return body;
	try {
		return JSON.parse(body);
	} catch {
		return undefined;
	}
}

/** Turns an HTTP answer into an outcome. Nova Poshta reports refusals with HTTP 200. */
export function readAnswer(
	status: number,
	rawBody: unknown,
	secret = '',
	retryAfterMs?: number,
): Outcome {
	if (status === 429) {
		return { kind: 'notDone', reason: 'Nova Poshta limits the request rate', retryAfterMs };
	}
	if (status >= 500) {
		return { kind: 'unknown', reason: `Nova Poshta answered with HTTP ${status}` };
	}

	const body = parse(rawBody);
	// Large directories are sometimes served as a plain list from a cached file.
	if (status < 300 && Array.isArray(body)) return { kind: 'ok', data: toRows(body), warnings: [] };

	const isEnvelope = body !== null && typeof body === 'object' && 'success' in body;
	if (!isEnvelope) {
		if (status >= 400) {
			return {
				kind: 'refused',
				message: `Nova Poshta answered with HTTP ${status}`,
				advice:
					'Check the addresses in the credential and that this server is allowed to reach Nova Poshta.',
				codes: [],
			};
		}
		return { kind: 'unknown', reason: 'Nova Poshta sent an answer that cannot be read' };
	}

	const envelope = body as IDataObject;
	if (envelope.success === true) {
		const total = Number((envelope.info as IDataObject | undefined)?.totalCount);
		return {
			kind: 'ok',
			data: toRows(envelope.data),
			warnings: toStrings(envelope.warnings).map((warning) => redact(warning, secret)),
			totalCount: Number.isFinite(total) ? total : undefined,
		};
	}

	const messages = toStrings(envelope.errors).map((message) => redact(message, secret));
	const codes = toStrings(envelope.errorCodes);
	if (messages.some((message) => RATE_LIMIT.test(message))) {
		return { kind: 'notDone', reason: 'Nova Poshta limits the request rate', retryAfterMs };
	}
	if (
		codes.includes(UNAVAILABLE_CODE) ||
		messages.some((message) => UNAVAILABLE.test(message)) ||
		(messages.length === 0 && codes.length === 0)
	) {
		return { kind: 'unknown', reason: 'Nova Poshta could not process the request' };
	}
	return {
		kind: 'refused',
		message: messages.join('; ') || `Nova Poshta declined the request (code ${codes.join(', ')})`,
		advice: adviceFor(codes, messages),
		codes,
	};
}

/** Codes of network conditions in which no connection was made, so nothing was sent. */
const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);

/**
 * n8n wraps a network failure together with the whole request, key included. Only the code is
 * taken from it, the text is written here.
 */
export function readFailure(failure: unknown): Outcome {
	let code = '';
	let current = failure as { code?: unknown; cause?: unknown } | undefined;
	for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth++) {
		if (typeof current.code === 'string') code = current.code;
		current = current.cause as typeof current;
	}
	const networkCode = /^[A-Z_]{3,40}$/.test(code) ? code : undefined;
	if (NOT_SENT.has(code)) {
		return { kind: 'notDone', reason: 'Nova Poshta could not be reached', networkCode };
	}
	return { kind: 'unknown', reason: 'The connection was lost before the answer came', networkCode };
}
