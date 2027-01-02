const carried = new WeakMap()
const NONE = Object.freeze({})

export function withInternal(input, flags) {
	const copy = {...input}
	carried.set(copy, Object.freeze({...internalOf(input), ...flags}))
	return copy
}

export function internalOf(input) {
	return carried.get(input) ?? NONE
}
