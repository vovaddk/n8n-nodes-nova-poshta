import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { NovaPoshta, NovaPoshtaApi, NovaPoshtaTrigger } from './helpers.mjs';

const root = new URL('../', import.meta.url);
const read = (path) => JSON.parse(readFileSync(new URL(path, root), 'utf8'));
const manifest = read('package.json');

test('package: built files, no runtime dependencies, no install scripts', () => {
	for (const file of [...manifest.n8n.nodes, ...manifest.n8n.credentials]) {
		assert.ok(existsSync(new URL(file, root)), file);
	}
	assert.equal(manifest.dependencies, undefined);
	assert.equal(manifest.n8n.strict, true);
	for (const script of ['preinstall', 'install', 'postinstall', 'prepare']) {
		assert.equal(manifest.scripts[script], undefined);
	}
});

test('package: node metadata names the package and the node', () => {
	for (const node of [new NovaPoshta(), new NovaPoshtaTrigger()]) {
		const { name, icon } = node.description;
		const file = `nodes/NovaPoshta/${name[0].toUpperCase()}${name.slice(1)}.node.json`;
		assert.equal(read(file).node, `${manifest.name}.${name}`);
		for (const path of [icon.light, icon.dark]) {
			assert.ok(existsSync(new URL(`dist/icons/${path.split('/').pop()}`, root)), path);
		}
	}
	assert.equal(new NovaPoshta().description.usableAsTool, true);
	assert.equal(new NovaPoshtaTrigger().description.usableAsTool, undefined);
});

test('credential: the key field is hidden and the button checks the answer', () => {
	const { properties, test: check } = new NovaPoshtaApi();
	assert.equal(properties.find(({ name }) => name === 'apiKey').typeOptions.password, true);
	assert.equal(check.rules[0].type, 'responseSuccessBody');
});

test('operations: every one is described, and says whether it changes the account', () => {
	const changes = /changes the account|cannot be undone/i;
	const reads = /reads only|creates nothing|as a pdf file/i;
	const operations = new NovaPoshta().description.properties
		.filter(({ name }) => name === 'operation')
		.flatMap(({ displayOptions, options }) =>
			options.map((option) => ({ ...option, resource: displayOptions.show.resource[0] })),
		);
	assert.equal(operations.length, 23);
	for (const { resource, value, description } of operations) {
		const doesChange = /^(create|update|delete|add|remove)/.test(value);
		assert.match(description, doesChange ? changes : reads, `${resource}:${value}`);
	}
});
