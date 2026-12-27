import {
	NodeConnectionTypes,
	NodeOperationError,
	type IDataObject,
	type INodeExecutionData,
	type INodeType,
	type INodeTypeDescription,
	type IPollFunctions,
} from 'n8n-workflow';
import { takeChanges, toWatch, type Memory, type Settings } from './shared/changes';
import { simplifyTracking } from './shared/status';
import { trackBatch, TRACKING_BATCH } from './shared/tracking';
import { normalizePhone, splitNumbers } from './shared/validate';
import { listWaybills, recentPeriod } from './shared/waybills';

const SAMPLE_SIZE = 5;
/**
 * n8n gives up on a scheduled check after 45 seconds. A check that asks less patiently ends in
 * time, and the next one repeats what is missing.
 */
const PATIENCE = { attempts: 2, timeoutMs: 12_000 };
const TIME_FOR_CHECK_MS = 38_000;
/** With less time than this no other batch is started. */
const TIME_FOR_BATCH_MS = 5_000;
const MAX_DAYS = 60;

const readDays = (node: IPollFunctions): number =>
	Math.min(Math.max(Number(node.getNodeParameter('days', 14)) || 14, 1), MAX_DAYS);

async function readNumbers(node: IPollFunctions, deadline: number): Promise<string[]> {
	if (node.getNodeParameter('watch') === 'numbers') {
		const numbers = splitNumbers(String(node.getNodeParameter('waybillNumbers', '')).toUpperCase());
		const wrong = numbers.find((number) => !/^[A-Z\d-]{10,36}$/i.test(number));
		if (numbers.length === 0 || wrong) {
			throw new NodeOperationError(
				node.getNode(),
				wrong ? `"${wrong}" is not a waybill number` : 'Set at least one waybill number',
			);
		}
		return numbers;
	}
	const { rows, complete } = await listWaybills(node, recentPeriod(readDays(node)), {
		...PATIENCE,
		deadline,
	});
	if (!complete) {
		throw new NodeOperationError(node.getNode(), 'There are too many waybills in the period', {
			description: 'Lower the number of days in the trigger.',
		});
	}
	return rows.map(({ IntDocNumber }) => String(IntDocNumber ?? '')).filter(Boolean);
}

export class NovaPoshtaTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Nova Poshta Trigger',
		name: 'novaPoshtaTrigger',
		icon: {
			light: 'file:../../icons/novaPoshta.svg',
			dark: 'file:../../icons/novaPoshta.dark.svg',
		},
		group: ['trigger'],
		version: 1,
		subtitle:
			'={{$parameter["watch"] === "account" ? "parcels of the account" : "chosen parcels"}}',
		description: 'Starts the workflow when the status of a Nova Poshta parcel changes',
		defaults: { name: 'Nova Poshta Trigger' },
		polling: true,
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [{ name: 'novaPoshtaApi', required: true }],
		properties: [
			{
				displayName: 'Watch',
				name: 'watch',
				type: 'options',
				default: 'account',
				required: true,
				description: 'Which parcels to follow',
				options: [
					{
						name: 'All Waybills of the Account',
						value: 'account',
						description: 'New waybills are followed as soon as they are created',
					},
					{
						name: 'Chosen Waybill Numbers',
						value: 'numbers',
						description: 'Also works for parcels that others send to you',
					},
				],
			},
			{
				displayName: 'Created in the Last Days',
				name: 'days',
				type: 'number',
				typeOptions: { minValue: 1, maxValue: 60 },
				default: 14,
				required: true,
				description:
					'How old the waybills to start with can be. A parcel already followed is followed to the end, even when it gets older.',
				displayOptions: { show: { watch: ['account'] } },
			},
			{
				displayName: 'Waybill Numbers',
				name: 'waybillNumbers',
				type: 'string',
				typeOptions: { rows: 4 },
				default: '',
				required: true,
				placeholder: 'e.g. 20450000000001, 20450000000002',
				description: 'Numbers separated by commas or new lines',
				displayOptions: { show: { watch: ['numbers'] } },
			},
			{
				displayName: 'New State',
				name: 'states',
				type: 'multiOptions',
				default: ['inTransit', 'atBranch', 'received', 'refused', 'returning'],
				required: true,
				description: 'The states to start the workflow for',
				options: [
					{ name: 'At Branch', value: 'atBranch', description: 'Waits in a branch or a locker' },
					{ name: 'Created', value: 'created', description: 'Not handed over yet' },
					{ name: 'Deleted', value: 'deleted', description: 'The waybill was deleted' },
					{ name: 'In Transit', value: 'inTransit', description: 'On the way' },
					{ name: 'Lost', value: 'lost', description: 'The parcel was destroyed' },
					{ name: 'Received', value: 'received', description: 'The recipient has it' },
					{ name: 'Refused', value: 'refused', description: 'The recipient did not take it' },
					{ name: 'Returning', value: 'returning', description: 'On the way back' },
					{ name: 'Unknown', value: 'unknown', description: 'A status this node does not know' },
				],
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				options: [
					{
						displayName: 'Phone',
						name: 'phone',
						type: 'string',
						default: '',
						placeholder: 'e.g. 0671234567',
						description:
							'The phone of the sender or the recipient. With it Nova Poshta returns more details.',
					},
					{
						displayName: 'Report Every Status',
						name: 'everyStatus',
						type: 'boolean',
						default: false,
						description:
							'Whether to also start when the status changes inside one state, for example from "on the way" to "arrived in the city"',
					},
					{
						displayName: 'Report First Check',
						name: 'reportFirst',
						type: 'boolean',
						default: false,
						description:
							'Whether the first check after publishing reports the current statuses. Otherwise it only remembers them.',
					},
				],
			},
		],
	};

	async poll(this: IPollFunctions): Promise<INodeExecutionData[][] | null> {
		const options = this.getNodeParameter('options', {}) as IDataObject;
		const phone = options.phone ? normalizePhone(options.phone) : '';
		if (phone === undefined) {
			throw new NodeOperationError(
				this.getNode(),
				'The phone must be a Ukrainian mobile number, for example 0671234567',
			);
		}
		const startedAt = Date.now();
		const deadline = startedAt + TIME_FOR_CHECK_MS;
		const listed = await readNumbers(this, deadline);

		if (this.getMode() === 'manual') {
			// A test run shows real data and leaves the memory of the published workflow alone.
			const sample = listed.slice(0, SAMPLE_SIZE).map((number) => ({ number, phone }));
			if (sample.length === 0) return null;
			const rows = await trackBatch(this, sample);
			const json = [...rows.values()].map((row) => ({
				...simplifyTracking(row),
				previousState: null,
				previousStatusCode: null,
				eventId: `${row.Number}-${row.StatusCode}-test`,
			}));
			return json.length ? [this.helpers.returnJsonArray(json)] : null;
		}

		const settings: Settings = {
			days: this.getNodeParameter('watch') === 'account' ? readDays(this) : 0,
			scope: `${this.getNode().credentials?.novaPoshtaApi?.id ?? ''}:${this.getNodeParameter('watch')}`,
			states: this.getNodeParameter('states', []) as string[],
			everyStatus: options.everyStatus === true,
			reportFirst: options.reportFirst === true,
		};
		const memory = this.getWorkflowStaticData('node') as Memory;
		const numbers = toWatch(memory, settings, listed, startedAt);

		const rows = new Map<string, IDataObject>();
		let firstProblem: unknown;
		let answered = 0;
		let unchecked: string | undefined;
		for (let start = 0; start < numbers.length; start += TRACKING_BATCH) {
			if (deadline - Date.now() < TIME_FOR_BATCH_MS) {
				unchecked = numbers[start];
				break;
			}
			const batch = numbers.slice(start, start + TRACKING_BATCH);
			try {
				const answer = await trackBatch(
					this,
					batch.map((number) => ({ number, phone })),
					{ ...PATIENCE, deadline },
				);
				for (const [number, row] of answer) rows.set(number, row);
				answered++;
			} catch (problem) {
				// The other batches are still reported. These parcels keep their old status in the
				// memory, so the next check finds the same changes.
				firstProblem ??= problem;
			}
		}
		if (answered === 0) {
			if (firstProblem !== undefined) {
				throw new NodeOperationError(this.getNode(), firstProblem as Error);
			}
			if (unchecked !== undefined) {
				throw new NodeOperationError(this.getNode(), 'Nova Poshta answers too slowly', {
					description:
						'Reading the list of waybills took all the time of this check. Lower the number of days if this repeats.',
				});
			}
		}
		if (firstProblem !== undefined || unchecked !== undefined) {
			this.logger.warn(
				'Nova Poshta Trigger: some parcels were not checked, the next check repeats',
			);
		}

		const changes = takeChanges(memory, settings, {
			rows,
			listed,
			startedAt,
			now: Date.now(),
			unchecked,
		});
		return changes.length ? [this.helpers.returnJsonArray(changes)] : null;
	}
}
