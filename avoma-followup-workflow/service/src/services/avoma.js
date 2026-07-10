// Avoma API client — fetch meeting details, notes, transcript, participants.
// Endpoint paths follow Avoma's public API shape; adjust to your account's
// version if needed. All non-2xx/transient failures are retried.
import config from '../config.js';
import { httpJson } from '../lib/retry.js';

function headers() {
  return {
    Authorization: `Bearer ${config.avoma.apiKey}`,
    'Content-Type': 'application/json',
  };
}

export async function getMeeting(meetingUuid) {
  return httpJson(`${config.avoma.apiBase}/meetings/${meetingUuid}`, { headers: headers() }, { label: 'avoma.getMeeting' });
}

export async function getMeetingNotes(meetingUuid) {
  // Avoma AI notes / smart summary. Returns notes, summary, key points, action items.
  return httpJson(`${config.avoma.apiBase}/meetings/${meetingUuid}/notes`, { headers: headers() }, { label: 'avoma.getNotes' });
}

export async function getTranscript(meetingUuid) {
  return httpJson(`${config.avoma.apiBase}/meetings/${meetingUuid}/transcript`, { headers: headers() }, { label: 'avoma.getTranscript' });
}

export async function listMeetingsForAccount({ ownerEmail, fromDate }) {
  const params = new URLSearchParams();
  if (ownerEmail) params.set('user_email', ownerEmail);
  if (fromDate) params.set('from_date', fromDate);
  return httpJson(`${config.avoma.apiBase}/meetings?${params}`, { headers: headers() }, { label: 'avoma.listMeetings' });
}

// Normalize the disparate Avoma payloads into the fields the prompt needs.
export function normalizeMeeting({ meeting, notes, transcript }) {
  const participants = (meeting?.attendees || meeting?.participants || []).map((p) => ({
    name: p.name || [p.first_name, p.last_name].filter(Boolean).join(' '),
    email: (p.email || '').toLowerCase(),
    title: p.title || p.job_title || '',
    company: p.company || p.organization || '',
    isOrganizer: !!(p.is_organizer || p.organizer),
  }));

  return {
    uuid: meeting?.uuid || meeting?.id,
    title: meeting?.subject || meeting?.title || 'Meeting',
    start: meeting?.start_at || meeting?.start_time || meeting?.scheduled_start,
    ownerEmail: (meeting?.organizer_email || meeting?.host_email || meeting?.user?.email || '').toLowerCase(),
    ownerName: meeting?.organizer_name || meeting?.host_name || meeting?.user?.name || '',
    participants,
    summary: notes?.summary || notes?.ai_summary || '',
    keyPoints: notes?.key_points || notes?.highlights || [],
    painPoints: notes?.pain_points || [],
    questions: notes?.questions || [],
    nextSteps: notes?.next_steps || [],
    actionItems: notes?.action_items || [],
    notesReady: !!(notes?.summary || notes?.ai_summary),
    transcriptText: transcript?.text || '',
  };
}
