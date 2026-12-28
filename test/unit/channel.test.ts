import { describe, expect, it } from 'vitest'

import { channelMatches, parseChannel } from '../../src/channel/channel.js'

const publishChannel = (value: unknown) =>
	parseChannel(value, {
		allowWildcard: false,
	})
const subscribeChannel = (value: unknown) =>
	parseChannel(value, {
		allowWildcard: true,
	})

describe('parseChannel', () => {
	it('reads the namespace and segments, with or without the slashes', () => {
		expect(publishChannel('/chat/conversation/42')).toEqual({
			namespace: 'chat',
			path: '/chat/conversation/42',
			segments: [
				'chat',
				'conversation',
				'42',
			],
			wildcard: false,
		})
		expect(publishChannel('default/channel')?.path).toBe('/default/channel')
		expect(publishChannel('/news/')?.path).toBe('/news')
		expect(publishChannel('news')?.segments).toEqual([
			'news',
		])
	})

	it('takes five segments, refuses six', () => {
		expect(publishChannel('/a/b/c/d/e')).not.toBeNull()
		expect(publishChannel('/a/b/c/d/e/f')).toBeNull()
	})

	it('takes 50 characters per segment, refuses 51', () => {
		expect(publishChannel(`/ns/${'a'.repeat(50)}`)).not.toBeNull()
		expect(publishChannel(`/ns/${'a'.repeat(51)}`)).toBeNull()
	})

	it.each([
		'/chat/a b',
		'/chat/usr_1',
		'/chat/-lead',
		'/chat/trail-',
		'/chat//double',
		'/',
		'',
		'//',
		'/chat/a.b',
	])('refuses %j', (channel) => {
		expect(publishChannel(channel)).toBeNull()
		expect(subscribeChannel(channel)).toBeNull()
	})

	it('refuses what is no string', () => {
		expect(publishChannel(42)).toBeNull()
		expect(publishChannel(null)).toBeNull()
	})

	it('takes dashes inside a segment', () => {
		expect(publishChannel('/user/usr-00Vd-x')).not.toBeNull()
	})

	it('takes a wildcard only to subscribe, only as the last segment', () => {
		expect(publishChannel('/chat/*')).toBeNull()
		expect(subscribeChannel('/chat/*')).toEqual({
			namespace: 'chat',
			path: '/chat/*',
			segments: [
				'chat',
			],
			wildcard: true,
		})
		expect(subscribeChannel('/chat/*/x')).toBeNull()
		expect(subscribeChannel('/chat/a*')).toBeNull()
		expect(subscribeChannel('/*')).toBeNull()
		expect(subscribeChannel('/a/b/c/d/*')).not.toBeNull()
		expect(subscribeChannel('/a/b/c/d/e/*')).toBeNull()
	})
})

describe('channelMatches', () => {
	const match = (subscription: string, published: string) =>
		channelMatches(subscribeChannel(subscription)!, publishChannel(published)!)

	it('matches an exact channel only', () => {
		expect(match('/chat/a', '/chat/a')).toBe(true)
		expect(match('/chat/a', '/chat/a/b')).toBe(false)
		expect(match('/chat/a', '/chat')).toBe(false)
		expect(match('/chat/a', '/Chat/a')).toBe(false)
	})

	it('matches a wildcard at any depth below its prefix, never the prefix itself', () => {
		expect(match('/chat/*', '/chat/a')).toBe(true)
		expect(match('/chat/*', '/chat/a/b/c')).toBe(true)
		expect(match('/chat/*', '/chat')).toBe(false)
		expect(match('/chat/a/*', '/chat/a/b')).toBe(true)
		expect(match('/chat/a/*', '/chat/b/a')).toBe(false)
		expect(match('/chat/*', '/chats/a')).toBe(false)
	})
})
