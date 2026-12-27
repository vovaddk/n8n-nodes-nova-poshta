import assert from 'node:assert/strict';
import { test } from 'node:test';
import { load } from './helpers.mjs';

const validate = load('shared/validate.js');
const dates = load('shared/dates.js');
const { redact } = load('shared/redact.js');
const { readAnswer, readFailure } = load('shared/envelope.js');
const { stateOf } = load('shared/status.js');
const { branchNumber } = load('shared/directory.js');

test('phones: usual spellings give one form', () => {
	for (const text of [
		'0671234567',
		'+380671234567',
		'380671234567',
		'00380671234567',
		'80671234567',
		'+38 (067) 123-45-67',
		'067.123.45.67',
	]) {
		assert.equal(validate.normalizePhone(text), '380671234567', text);
	}
});

test('phones: anything else is turned down', () => {
	for (const text of [
		'',
		'12345',
		'+48123456789',
		'0171234567',
		'0441234567',
		'06712345678',
		'no phone',
		null,
	]) {
		assert.equal(validate.normalizePhone(text), undefined, String(text));
	}
});

test('packages: weight and sides are checked for the cargo type', () => {
	const check = (row, type = 'Parcel') => {
		const problems = new validate.Problems();
		validate.readPackages(
			[{ weight: 1, length: 10, width: 10, height: 10, ...row }],
			type,
			problems,
		);
		return problems.list;
	};
	assert.deepEqual(check({}), []);
	assert.deepEqual(check({ weight: '1,5' }), []);
	assert.equal(check({ weight: 0 }).length, 1);
	assert.equal(check({ weight: 31 }).length, 1);
	assert.equal(check({ weight: 31 }, 'Cargo').length, 0);
	assert.equal(check({ weight: 2 }, 'Documents').length, 1);
	assert.equal(check({ weight: 'x', length: 0, width: 301, height: '' }).length, 4);
});

test('names: Ukrainian letters only, any apostrophe', () => {
	const read = (value, required) => {
		const problems = new validate.Problems();
		return [validate.readName(value, 'Name', problems, required), problems.list.length];
	};
	assert.deepEqual(read('Дем’ян'), ["Дем'ян", 0]);
	assert.deepEqual(read('  Нечуй-Левицький '), ['Нечуй-Левицький', 0]);
	assert.equal(read('John')[1], 1);
	assert.equal(read('')[1], 1);
	assert.equal(read('', false)[1], 0);
});

test('order reference: length and characters', () => {
	const problems = (value) => {
		const list = new validate.Problems();
		validate.readReference(value, list);
		return list.list.length;
	};
	assert.equal(problems('1042-2'), 0);
	assert.equal(problems('Замовлення_7'), 0);
	assert.equal(problems(''), 1);
	assert.equal(problems('a,b'), 1);
	assert.equal(problems('x'.repeat(37)), 1);
});

test('ship date: today to six days ahead in Kyiv', () => {
	const today = dates.kyivDay();
	const check = (value) => {
		const problems = new validate.Problems();
		validate.readShipDate(value, problems);
		return problems.list.length;
	};
	assert.equal(check(undefined), 0);
	assert.equal(check(today), 0);
	assert.equal(check(dates.addDays(today, 6)), 0);
	assert.equal(check(dates.addDays(today, 7)), 1);
	assert.equal(check(dates.addDays(today, -1)), 1);
	assert.equal(check('soon'), 1);
	assert.equal(check('2027-02-31'), 1);
});

test('dates: late evening in UTC is already the next day in Kyiv', () => {
	assert.equal(dates.kyivDay(new Date('2027-01-31T22:30:00Z')), '2027-02-01');
	assert.equal(dates.readDay('2027-01-31T22:30:00.000Z'), '2027-02-01');
	assert.equal(dates.readDay('2027-01-31T22:30:00'), '2027-01-31');
	assert.equal(dates.readDay('31.01.2027'), '2027-01-31');
});

test('dates: moments get the offset of Kyiv, summer and winter', () => {
	assert.equal(dates.toIso('2027-01-15 10:00:00'), '2027-01-15T10:00:00+02:00');
	assert.equal(dates.toIso('15-07-2027 10:00:00'), '2027-07-15T10:00:00+03:00');
	assert.equal(dates.toIso('15.07.2027'), '2027-07-15');
	// An hour after the clocks go forward on 28 March 2027.
	assert.equal(dates.toIso('2027-03-28 04:30:00'), '2027-03-28T04:30:00+03:00');
	for (const empty of ['0000-00-00 00:00:00', '', null, undefined, '0001-01-01 00:00:00']) {
		assert.equal(dates.toIso(empty), null);
	}
});

test('redact: the key, phones and emails do not get through', () => {
	const secret = 'my key/1';
	const text = redact(
		`bad ${secret} and ${encodeURIComponent(secret)}, apiKey: "abc", /apiKey/xyz, +380671234567, name@example.com, <b>0123456789abcdef0123456789abcdef</b>`,
		secret,
	);
	for (const part of [
		'my key',
		'my%20key',
		'abc',
		'xyz',
		'671234567',
		'example.com',
		'<b>',
		'0123456789abcdef',
	]) {
		assert.ok(!text.includes(part), `${part} in: ${text}`);
	}
	assert.equal(redact('Waybill 20450000000001'), 'Waybill 20450000000001');
	assert.ok(redact('x'.repeat(5000)).length < 500);
});

test('answers: HTTP 200 with success false is a refusal with advice', () => {
	const outcome = readAnswer(200, {
		success: false,
		data: [],
		errors: ['API key expired'],
		errorCodes: ['20000200068'],
	});
	assert.equal(outcome.kind, 'refused');
	assert.match(outcome.advice, /API key/);
});

test('answers: errors may be an object with numbered keys', () => {
	const outcome = readAnswer(200, {
		success: false,
		errors: { 1: 'First', 2: 'Second' },
		errorCodes: { 1: '20000400455' },
	});
	assert.equal(outcome.message, 'First; Second');
	assert.match(outcome.advice, /past/);
});

test('answers: only a clear "no" counts as a refusal', () => {
	const kind = (status, body) => readAnswer(status, body).kind;
	assert.equal(kind(200, { success: true, data: [] }), 'ok');
	assert.equal(kind(200, { success: false, errors: ['To many requests'] }), 'notDone');
	assert.equal(kind(429, ''), 'notDone');
	assert.equal(kind(200, '<html>'), 'unknown');
	assert.equal(kind(200, { success: false, errors: [] }), 'unknown');
	assert.equal(
		kind(200, { success: false, errors: ['x'], errorCodes: ['20000100016'] }),
		'unknown',
	);
	assert.equal(kind(502, 'x'), 'unknown');
	assert.equal(kind(403, 'x'), 'refused');
	assert.equal(kind(200, [{ Ref: '1' }]), 'ok');
});

test('failures: only the network code is used, never the request', () => {
	const wrap = (code) => {
		const failure = new Error('POST https://x/ {"apiKey":"secret"}');
		failure.cause = Object.assign(new Error('inner'), { code });
		return readFailure(failure);
	};
	assert.equal(wrap('ECONNREFUSED').kind, 'notDone');
	assert.equal(wrap('ENOTFOUND').kind, 'notDone');
	for (const code of ['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', undefined]) {
		assert.equal(wrap(code).kind, 'unknown');
	}
	assert.ok(!JSON.stringify([wrap('ECONNREFUSED'), wrap('ECONNRESET')]).includes('secret'));
});

test('states: every known code has a state, others are unknown', () => {
	const expected = {
		created: [1],
		deleted: [2],
		notFound: [3],
		inTransit: [4, 41, 5, 6, 12, 15, 101, 104, 111, 112],
		atBranch: [7, 8, 107],
		received: [9, 10, 11, 106],
		refused: [103],
		returning: [102, 105],
		lost: [124],
		unknown: [999, ''],
	};
	for (const [state, codes] of Object.entries(expected)) {
		for (const code of codes) assert.equal(stateOf(String(code)), state, String(code));
	}
});

test('branch numbers are read from the text that shops store', () => {
	assert.equal(branchNumber('5'), '5');
	assert.equal(branchNumber('Відділення №12 (до 30 кг на одне місце): вул. Прикладна, 7'), '12');
	assert.equal(branchNumber('Поштомат № 4021: вул. Прикладна'), '4021');
	assert.equal(branchNumber('вул. Прикладна, 7'), undefined);
});

test('very long texts are turned down or cut before any pattern reads them', () => {
	const started = performance.now();
	assert.equal(dates.readDay('T'.repeat(300_000)), undefined);
	assert.ok(redact('<'.repeat(300_000)).length < 500);
	assert.ok(redact('a'.repeat(300_000)).length < 500);
	assert.ok(performance.now() - started < 2000);
});

test('money: an unclear thousands sign is not guessed', () => {
	const read = (value) => {
		const problems = new validate.Problems();
		return [validate.readMoney(value, 'Value', 1, problems), problems.list.length];
	};
	assert.deepEqual(read('1200,50'), [1200.5, 0]);
	assert.deepEqual(read(0.1 + 1.2), [1.3, 0]);
	assert.deepEqual(read('1,200'), [0, 1]);
});
