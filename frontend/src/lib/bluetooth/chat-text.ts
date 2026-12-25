/**
 * The readable line put in front of NG data, for neighbours who see the message
 * in the plain BitChat app. Written in the sender's language.
 */

import type { NGMeshMessage } from './protocol.ts';

type Translate = (key: string, options?: { values?: Record<string, string> }) => string;

/** The full text is in the data line; the summary only has to be recognisable. */
const MAX_TITLE = 120;
const MAX_DETAIL = 200;

function clip(value: unknown, max: number): string {
	const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
	const chars = Array.from(text);
	return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : text;
}

function headline(msg: NGMeshMessage, t: Translate): string {
	const { data } = msg;
	const title = clip(data.title, MAX_TITLE);
	switch (msg.type) {
		case 'emergency_ticket': {
			if (data.ticket_type === 'offer') return t('mesh.chat_offer', { values: { title } });
			const urgency = t(`crisis.priority.${data.urgency ?? 'medium'}`);
			const key = data.ticket_type === 'emergency_ping' ? 'mesh.chat_ping' : 'mesh.chat_request';
			return t(key, { values: { urgency, title } });
		}
		case 'ticket_comment':
			return t('mesh.chat_comment', { values: { body: clip(data.body, MAX_DETAIL) } });
		case 'crisis_vote':
			return t(data.vote_type === 'deactivate' ? 'mesh.chat_vote_blue' : 'mesh.chat_vote_red');
		case 'resource_request':
			return t('mesh.chat_resource_request', { values: { title } });
		case 'resource_offer':
			return t('mesh.chat_resource_offer', { values: { title } });
		case 'location_checkin': {
			const keys: Record<string, string> = {
				need_help: 'mesh.chat_checkin_need_help',
				evacuating: 'mesh.chat_checkin_evacuating'
			};
			return t(keys[String(data.status)] ?? 'mesh.chat_checkin_safe');
		}
		default:
			return '';
	}
}

export function chatSummary(msg: NGMeshMessage, t: Translate): string {
	const lines = [`[NeighbourGood] ${headline(msg, t)}`.trim()];
	const detail = clip(msg.data.description ?? msg.data.note, MAX_DETAIL);
	if (detail) lines.push(detail);
	if (typeof msg.data.lat === 'number' && typeof msg.data.lng === 'number') {
		lines.push(`${msg.data.lat.toFixed(5)}, ${msg.data.lng.toFixed(5)}`);
	}
	return lines.join('\n');
}
