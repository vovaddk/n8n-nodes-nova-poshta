// Checks the ready workflows without n8n: every parameter exists in the node, and every
// expression works on the data that the node before it really gives. The real n8n runs the same
// files in scripts/e2e.mjs.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, before, beforeEach, describe, test } from 'node:test';
import { prepareWorkflow, readWorkflow, workflowNames } from '../scripts/prepare-workflow.mjs';
import {
	CONTACT,
	execute,
	NovaPoshta,
	NovaPoshtaTrigger,
	order,
	publishTrigger,
	SENDER,
	startStandIn,
} from './helpers.mjs';

const require = createRequire(import.meta.url);
const { DateTime } = createRequire(require.resolve('n8n-workflow'))('luxon');
const OWN = 'n8n-nodes-nova-poshta.novaPoshta';

let api;
before(async () => (api = await startStandIn()));
beforeEach(() => api.reset());
after(() => api.stop());

describe('files', () => {
	for (const name of workflowNames()) {
		test(`${name}: nodes, links and parameters are right`, () => {
			const workflow = readWorkflow(name);
			const names = new Set(workflow.nodes.map((node) => node.name));
			assert.equal(names.size, workflow.nodes.length);
			assert.equal(workflow.active, false);
			assert.ok(!JSON.stringify(workflow).includes('"credentials"'));
			for (const [from, outputs] of Object.entries(workflow.connections)) {
				assert.ok(names.has(from), from);
				for (const { node } of Object.values(outputs).flat(2)) assert.ok(names.has(node), node);
			}
			for (const node of workflow.nodes.filter(({ type }) => type.startsWith(OWN))) {
				const { description } = new (
					node.type.endsWith('Trigger') ? NovaPoshtaTrigger : NovaPoshta
				)();
				const known = new Set([
					...description.properties.map((property) => property.name),
					...(node.type.endsWith('Tool') ? ['descriptionType', 'toolDescription'] : []),
					...(node.type.endsWith('Trigger') ? ['pollTimes'] : []),
				]);
				for (const key of Object.keys(node.parameters)) {
					assert.ok(known.has(key), `${node.name}: ${key}`);
				}
				for (const property of description.properties) {
					const { resource, operation } = property.displayOptions?.show ?? {};
					const isShown =
						resource?.includes(node.parameters.resource) &&
						operation?.includes(node.parameters.operation);
					const missing =
						isShown &&
						property.required &&
						property.default === '' &&
						!(property.name in node.parameters);
					const isOther = Object.entries(property.displayOptions?.show ?? {}).some(
						([key, values]) => key in node.parameters && !values.includes(node.parameters[key]),
					);
					assert.ok(!missing || isOther, `${node.name}: ${property.name} is required`);
				}
			}
		});
	}

	test('the tool that changes the account is switched off', () => {
		for (const { type, parameters, disabled } of readWorkflow('ai-assistant').nodes) {
			if (!type.endsWith('novaPoshtaTool')) continue;
			assert.equal(Boolean(disabled), parameters.operation === 'create', parameters.operation);
		}
	});
});

/** A small part of n8n: enough for the nodes that these workflows use. */
async function runWorkflow(name, input) {
	const workflow = prepareWorkflow(name, {
		notifyUrl: `${api.url}/_notify`,
		sender: SENDER,
		contact: CONTACT,
	});
	const results = {};
	const fill = (value, $json) => {
		if (Array.isArray(value)) return value.map((one) => fill(one, $json));
		if (value !== null && typeof value === 'object') {
			return Object.fromEntries(Object.entries(value).map(([key, one]) => [key, fill(one, $json)]));
		}
		if (typeof value !== 'string' || !value.startsWith('=')) return value;
		const scope = {
			$json,
			$now: DateTime.now().setZone('Europe/Kiev'),
			DateTime,
			$: (node) => ({ item: { json: results[node][0].json } }),
		};
		const calculate = (code) =>
			new Function(...Object.keys(scope), `return (${code})`)(...Object.values(scope));
		const whole = /^=\{\{([\s\S]*)\}\}$/.exec(value);
		if (whole) return calculate(whole[1]);
		return value.slice(1).replace(/\{\{(.*?)\}\}/g, (_, code) => calculate(code));
	};
	const passes = (node, { json }) => fill(node.parameters.conditions.conditions[0].leftValue, json);

	const kinds = {
		filter: (node, items) => [items.filter((item) => passes(node, item) === true)],
		if: (node, items) => [
			items.filter((item) => passes(node, item) === true),
			items.filter((item) => passes(node, item) === false),
		],
		summarize(node, items) {
			const field = node.parameters.fieldsToSplitBy;
			const groups = Map.groupBy(items, ({ json }) => json[field]);
			return [
				[...groups].map(([key, all]) => ({ json: { [field]: key, count_number: all.length } })),
			];
		},
		aggregate(node, items) {
			const { aggregate, destinationFieldName, fieldsToAggregate } = node.parameters;
			if (aggregate === 'aggregateAllItemData') {
				return [[{ json: { [destinationFieldName]: items.map(({ json }) => json) } }]];
			}
			const [{ fieldToAggregate, outputFieldName }] = fieldsToAggregate.fieldToAggregate;
			return [[{ json: { [outputFieldName]: items.map(({ json }) => json[fieldToAggregate]) } }]];
		},
		async httpRequest(node, items) {
			for (const { json } of items) {
				await fetch(node.parameters.url, {
					method: 'POST',
					body: fill(node.parameters.jsonBody, json),
				});
			}
			return [items];
		},
		respondToWebhook: (node, items) => [
			items.map(({ json }) => ({ json: fill(node.parameters.responseBody, json) })),
		],
	};

	async function visit(node, items) {
		if (items.length === 0) return;
		let outputs;
		if (node.type === OWN) {
			const all = await execute(
				api.credentials,
				items.map(({ json }) => fill(node.parameters, json)),
				{ continueOnFail: node.onError === 'continueErrorOutput' },
			);
			outputs = [all.filter((item) => !item.error), all.filter((item) => item.error)];
		} else {
			outputs = await kinds[node.type.split('.')[1]](node, items);
		}
		results[node.name] = outputs.flat();
		await follow(node, outputs);
	}
	async function follow(node, outputs) {
		const links = workflow.connections[node.name]?.main ?? [];
		for (const [index, targets] of links.entries()) {
			for (const target of targets) {
				await visit(
					workflow.nodes.find((other) => other.name === target.node),
					outputs[index] ?? [],
				);
			}
		}
	}

	const start = workflow.nodes.find(({ type }) => /Trigger$|\.webhook$/.test(type));
	await follow(start, [input]);
	return results;
}

export const shopOrder = (id, more = {}) => ({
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
const create = async (orderReference) =>
	(await execute(api.credentials, order({ orderReference })))[0].json.number;
const messages = async () => (await api.state()).messages;

test('order-to-waybill: the number comes back, a repeat gives the same one', async () => {
	const send = (body) => runWorkflow('order-to-waybill', [{ json: { body } }]);
	const first = (await send(shopOrder('77')))['Answer with the number'][0].json;
	assert.match(first.number, /^\d{14}$/);
	assert.equal(first.label, `${first.number}.pdf`);
	const second = (await send(shopOrder('77')))['Answer with the number'][0].json;
	assert.deepEqual([second.number, second.alreadyExisted], [first.number, true]);

	const wrong = await send(shopOrder('78', { weight: 0 }));
	assert.match(wrong['Answer with the reason'][0].json.error, /weight/);
	assert.equal((await api.state()).waybills.length, 1);
});

test('parcel-arrived: arrival and refusal go to different messages', async () => {
	const numbers = [await create('1'), await create('2'), await create('3')];
	const { parameters } = readWorkflow('parcel-arrived').nodes.find(({ type }) =>
		type.endsWith('Trigger'),
	);
	const trigger = publishTrigger(api.credentials, parameters);
	await trigger.check();
	await api.track(numbers[0], '7');
	await api.track(numbers[1], '103');
	await api.track(numbers[2], '5');
	const events = await trigger.check();
	await runWorkflow(
		'parcel-arrived',
		events.map((json) => ({ json })),
	);
	const sent = await messages();
	assert.equal(sent.length, 2);
	assert.match(sent[0], new RegExp(`Order 1: parcel ${numbers[0]} is waiting. Львів`));
	assert.match(sent[1], new RegExp(`Order 2: the recipient refused parcel ${numbers[1]}`));
});

test('uncollected-reminder: only parcels that have waited for more than three days', async () => {
	const [late, fresh, gone] = [await create('1'), await create('2'), await create('3')];
	await api.track(late, '7', { arrivedDaysAgo: 4 });
	await api.track(fresh, '7', { arrivedDaysAgo: 1 });
	await api.track(gone, '9');
	await runWorkflow('uncollected-reminder', [{ json: {} }]);
	const sent = await messages();
	assert.equal(sent.length, 1);
	assert.match(sent[0], new RegExp(`Parcel ${late} \\(order 1\\)`));
});

test('daily-report: one message with counts', async () => {
	await create('1');
	await api.track(await create('2'), '7');
	await api.track(await create('3'), '7');
	await runWorkflow('daily-report', [{ json: {} }]);
	const [text, ...rest] = await messages();
	assert.equal(rest.length, 0);
	assert.match(text, /atBranch: 2/);
	assert.match(text, /created: 1/);
});

test('evening-registry: only parcels that are not handed over', async () => {
	const waiting = [await create('1'), await create('2')];
	await api.track(await create('3'), '5');
	const results = await runWorkflow('evening-registry', [{ json: {} }]);
	assert.deepEqual(results['Create registry'][0].json.added.sort(), waiting);
	assert.match(results['Download registry'][0].json.fileName, /^registry-/);
});
