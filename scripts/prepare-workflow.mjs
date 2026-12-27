// Fills in what a person fills in after importing one of the workflows: credentials, the sender
// and the address for messages. Used by the tests only.
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const folder = fileURLToPath(new URL('../workflows/', import.meta.url));

export const NOVA_POSHTA = { id: 'npTestCredential', name: 'Nova Poshta stand-in' };
export const HEADER = { id: 'npTestHeader', name: 'Order header' };

export const workflowNames = () =>
	readdirSync(folder)
		.filter((file) => file.endsWith('.json'))
		.map((file) => file.replace(/\.json$/, ''));

export const readWorkflow = (name) => JSON.parse(readFileSync(`${folder}${name}.json`, 'utf8'));

export function prepareWorkflow(name, { notifyUrl, sender, contact }) {
	const workflow = readWorkflow(name);
	for (const node of workflow.nodes) {
		if (node.type.startsWith('n8n-nodes-nova-poshta.')) {
			node.credentials = { novaPoshtaApi: NOVA_POSHTA };
		}
		if (node.type.endsWith('.webhook')) node.credentials = { httpHeaderAuth: HEADER };
		if (node.type.endsWith('.httpRequest')) node.parameters.url = notifyUrl;
		if (node.parameters.sender) node.parameters.sender = { mode: 'id', value: sender, __rl: true };
		if (node.parameters.senderContact) {
			node.parameters.senderContact = { mode: 'id', value: contact, __rl: true };
		}
	}
	return workflow;
}
