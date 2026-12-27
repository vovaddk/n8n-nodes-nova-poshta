import {
	NodeOperationError,
	type IDataObject,
	type IExecuteFunctions,
	type INodeExecutionData,
	type INodeParameterResourceLocator,
} from 'n8n-workflow';
import type { Problems } from './validate';

/** What the user chose in a field with a list: how it was given and the value itself. */
export interface Choice {
	mode: string;
	value: string;
}

/** Longer than any name of a city, branch or street. Text from an order form can be anything. */
const MAX_CHOICE_LENGTH = 200;

/**
 * One run of the node on one item. `once` keeps answers for the run, so a hundred orders to the
 * same city ask for that city one time.
 */
export class ItemContext {
	constructor(
		readonly node: IExecuteFunctions,
		readonly index: number,
		private readonly memory: Map<string, Promise<unknown>>,
	) {}

	text(name: string): string {
		return String(this.node.getNodeParameter(name, this.index, '') ?? '').trim();
	}

	value<T>(name: string, fallback: T): T {
		return this.node.getNodeParameter(name, this.index, fallback) as T;
	}

	collection(name: string): IDataObject {
		return this.value<IDataObject>(name, {});
	}

	choice(name: string): Choice {
		const raw = this.value<INodeParameterResourceLocator | string | number>(name, '');
		const isObject = raw !== null && typeof raw === 'object';
		const value = String((isObject ? raw.value : raw) ?? '').trim();
		if (value.length > MAX_CHOICE_LENGTH) {
			throw this.problem(`The value of the field "${name}" is too long`);
		}
		return { mode: isObject ? String(raw.mode ?? 'id') : 'id', value };
	}

	/** The number of rows to return, or no limit when "Return All" is on. */
	limit(): number {
		return this.value('returnAll', false) ? Infinity : Math.max(1, this.value('limit', 50));
	}

	async once<T>(key: string, load: () => Promise<T>): Promise<T> {
		let answer = this.memory.get(key) as Promise<T> | undefined;
		if (!answer) {
			answer = load();
			this.memory.set(key, answer);
			// An unsuccessful answer must not be kept for the next items.
			answer.catch(() => this.memory.delete(key));
		}
		return await answer;
	}

	problem(message: string, description?: string): NodeOperationError {
		return new NodeOperationError(this.node.getNode(), message, {
			itemIndex: this.index,
			description,
		});
	}

	/** Ends the work on the item when the input is not right. */
	assertNone(problems: Problems): void {
		if (problems.list.length === 0) return;
		const [first, ...rest] = problems.list;
		throw this.problem(
			rest.length ? `${first} (and ${rest.length} more)` : first,
			rest.length
				? `Nothing was sent. Correct these values: ${problems.list.join('; ')}.`
				: 'Nothing was sent. Correct the value and run the node again.',
		);
	}

	rows(rows: IDataObject[]): INodeExecutionData[] {
		return rows.map((json) => ({ json, pairedItem: { item: this.index } }));
	}
}
