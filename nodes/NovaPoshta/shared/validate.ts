import type { IDataObject } from 'n8n-workflow';
import { addDays, kyivDay, readDay } from './dates';

/** Collects everything that is wrong with the input, so that it can be corrected in one go. */
export class Problems {
	readonly list: string[] = [];

	add(problem: string): void {
		this.list.push(problem);
	}
}

/** Any usual spelling of a Ukrainian mobile number as `380XXXXXXXXX`. */
export function normalizePhone(value: unknown): string | undefined {
	const digits = String(value ?? '').replace(/[\s().+\-\u00a0]/g, '');
	// Codes of mobile operators change, so only the codes that are surely landlines are left out.
	const match = /^(?:(?:00)?38|8)?(0(?:39|[5-9]\d)\d{7})$/.exec(digits);
	return match ? `38${match[1]}` : undefined;
}

export function readPhone(value: unknown, whose: string, problems: Problems): string {
	const phone = normalizePhone(value);
	if (!phone) {
		problems.add(`${whose} phone must be a Ukrainian mobile number, for example 0671234567`);
	}
	return phone ?? '';
}

/** Numbers from web forms often have a decimal comma. */
export function toNumber(value: unknown): number {
	if (typeof value === 'number') return value;
	const text = String(value ?? '')
		.replace(/[\s\u00a0]/g, '')
		.replace(',', '.');
	return text === '' ? NaN : Number(text);
}

export function readName(
	value: unknown,
	what: string,
	problems: Problems,
	required = true,
): string {
	const name = String(value ?? '')
		.trim()
		.replace(/[`´‘’ʼ]/g, "'")
		.replace(/\s+/g, ' ');
	if (!name) {
		if (required) problems.add(`${what} is empty`);
		return '';
	}
	if (!/^[а-щьюяґєії][а-щьюяґєії' -]*$/i.test(name) || name.length > 36) {
		problems.add(`${what} must be written in Ukrainian letters, up to 36 of them`);
	}
	return name;
}

export interface Package {
	weight: number;
	length: number;
	width: number;
	height: number;
}

export const CARGO_TYPES = ['Parcel', 'Documents', 'Cargo'] as const;
export type CargoType = (typeof CARGO_TYPES)[number];

const MIN_WEIGHT = 0.1;
/** Above this weight a shipment is handled as cargo. */
const MAX_PARCEL_WEIGHT = 30;
const MAX_CARGO_WEIGHT = 1000;
const MAX_DOCUMENT_WEIGHT = 1;
const MAX_SIDE = 300;

/** The volumetric weight of Nova Poshta: cubic centimeters divided by 4000. */
export const volumeWeight = ({ length, width, height }: Package): number =>
	(length * width * height) / 4000;

export function readPackages(
	rows: IDataObject[],
	cargoType: CargoType,
	problems: Problems,
): Package[] {
	return rows.map((row, index) => {
		const name = rows.length > 1 ? `Package ${index + 1}: ` : '';
		const side = (value: unknown, label: string): number => {
			const size = toNumber(value);
			if (!(size >= 1 && size <= MAX_SIDE)) {
				problems.add(`${name}${label} must be from 1 to ${MAX_SIDE} cm`);
			}
			return size;
		};
		const weight = toNumber(row.weight);
		const limit = {
			Documents: MAX_DOCUMENT_WEIGHT,
			Parcel: MAX_PARCEL_WEIGHT,
			Cargo: MAX_CARGO_WEIGHT,
		}[cargoType];
		if (!(weight >= MIN_WEIGHT && weight <= limit)) {
			problems.add(
				`${name}weight must be from ${MIN_WEIGHT} to ${limit} kg for the type ${cargoType}`,
			);
		}
		return {
			weight,
			length: side(row.length, 'length'),
			width: side(row.width, 'width'),
			height: side(row.height, 'height'),
		};
	});
}

export interface Branch {
	ref: string;
	name: string;
	isLocker: boolean;
	/** 0 when Nova Poshta does not state a limit. */
	maxPackageWeight: number;
	maxTotalWeight: number;
	/** Longest side first, or undefined when not stated. */
	maxSides?: [number, number, number];
	works: boolean;
}

const LOCKER_TYPES = new Set([
	'f9316480-5f2d-425d-bc2c-ac7cd29decf0',
	'95dc212d-479c-4ffb-a8ab-8c1b9073d0bc',
]);
const LOCKER_SIDES: [number, number, number] = [60, 40, 30];
const LOCKER_WEIGHT = 20;

const longestFirst = (sides: number[]): [number, number, number] =>
	[...sides].sort((a, b) => b - a) as [number, number, number];

export function readBranch(row: IDataObject): Branch {
	const isLocker =
		LOCKER_TYPES.has(String(row.TypeOfWarehouse ?? '')) ||
		/post(omat|machine)/i.test(String(row.CategoryOfWarehouse ?? ''));
	const stated = row.ReceivingLimitationsOnDimensions as IDataObject | undefined;
	const sides = [stated?.Length, stated?.Width, stated?.Height].map(Number);
	const hasSides = sides.every((side) => side > 0);
	const weights = [row.PlaceMaxWeightAllowed, row.TotalMaxWeightAllowed].map(
		(value) => Number(value) || 0,
	);
	const status = String(row.WarehouseStatus ?? 'Working');
	return {
		ref: String(row.Ref ?? ''),
		name: String(row.Description ?? ''),
		isLocker,
		maxPackageWeight: weights[0] || (isLocker ? LOCKER_WEIGHT : 0),
		maxTotalWeight: weights[1],
		maxSides: hasSides ? longestFirst(sides) : isLocker ? LOCKER_SIDES : undefined,
		works: status === 'Working' && String(row.DenyToSelect ?? '0') !== '1',
	};
}

/** What the chosen branch accepts, checked before the waybill is sent. */
export function checkBranch(
	branch: Branch,
	packages: Package[],
	cargoType: CargoType,
	problems: Problems,
): void {
	if (!branch.works) problems.add(`"${branch.name}" does not accept parcels now`);
	const total = packages.reduce((sum, { weight }) => sum + weight, 0);
	if (branch.maxTotalWeight && total > branch.maxTotalWeight) {
		problems.add(`"${branch.name}" accepts up to ${branch.maxTotalWeight} kg in one shipment`);
	}
	for (const item of packages) {
		if (branch.maxPackageWeight && item.weight > branch.maxPackageWeight) {
			problems.add(`"${branch.name}" accepts packages up to ${branch.maxPackageWeight} kg`);
		}
		const sides = longestFirst([item.length, item.width, item.height]);
		if (branch.maxSides?.some((limit, index) => sides[index] > limit)) {
			problems.add(`"${branch.name}" accepts packages up to ${branch.maxSides.join('×')} cm`);
		}
	}
	if (!branch.isLocker) return;
	if (packages.length > 1) problems.add('A parcel locker takes one package per waybill');
	if (cargoType === 'Cargo') {
		problems.add('A parcel locker takes only the types Parcel and Documents');
	}
}

export const MAX_REFERENCE_LENGTH = 36;

export function readReference(value: unknown, problems: Problems): string {
	const reference = String(value ?? '').trim();
	if (!reference) {
		problems.add(
			'Order reference is empty. It is needed to find the waybill if the answer is lost',
		);
	} else if (reference.length > MAX_REFERENCE_LENGTH || !/^[\p{L}\p{N}._/#-]+$/u.test(reference)) {
		problems.add(
			`Order reference must have up to ${MAX_REFERENCE_LENGTH} letters, digits or the signs . _ / # -`,
		);
	}
	return reference;
}

export function readMoney(value: unknown, what: string, minimum: number, problems: Problems) {
	const amount = toNumber(value);
	// "1,200" can mean 1.2 or 1200, so it is not guessed.
	if (typeof value === 'string' && /[.,]\d{3,}\s*$/.test(value)) {
		problems.add(`${what} must have at most two digits after the decimal point`);
		return 0;
	}
	if (!(amount >= minimum && amount <= 1_000_000)) {
		problems.add(`${what} must be a number from ${minimum} to 1000000`);
	}
	return Math.round(amount * 100) / 100;
}

/** Nova Poshta takes shipments for today and a few days ahead. */
const MAX_DAYS_AHEAD = 6;

export function readShipDate(value: unknown, problems: Problems): string {
	const today = kyivDay();
	if (value === undefined || value === '' || value === null) return today;
	const day = readDay(value);
	if (!day) {
		problems.add('Ship date must be a date, for example 2027-01-31');
		return today;
	}
	if (day < today || day > addDays(today, MAX_DAYS_AHEAD)) {
		problems.add(`Ship date must be from today to ${MAX_DAYS_AHEAD} days ahead (Kyiv time)`);
	}
	return day;
}

export const isRef = (value: string): boolean =>
	/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);

export const isWaybillNumber = (value: string): boolean => /^\d{14}$/.test(value);

/** Numbers typed or pasted in one field: separated by commas, spaces or new lines. */
export function splitNumbers(value: unknown): string[] {
	const items = Array.isArray(value) ? value : String(value ?? '').split(/[\s,;]+/);
	return [...new Set(items.map((item) => String(item).trim()).filter(Boolean))];
}
