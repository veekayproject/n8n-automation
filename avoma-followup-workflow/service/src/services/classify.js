// Turns raw Avoma payloads into a normalized, classified draft-request:
// external vs internal, primary contact, pricing detection, call sequence.
import config from '../config.js';

const domainOf = (email) => (email || '').toLowerCase().split('@')[1] || '';

export function isInternalEmail(email) {
  const e = (email || '').toLowerCase();
  if (config.treatAsInternalEmails.includes(e)) return true;
  return config.internalDomains.includes(domainOf(e));
}

function participantsOf(meeting) {
  const raw = meeting.attendees || meeting.participants || [];
  return raw
    .map((p) => ({
      name: p.name || [p.first_name, p.last_name].filter(Boolean).join(' '),
      email: (p.email || '').toLowerCase(),
      title: p.title || p.job_title || '',
      company: p.company || p.organization || '',
      isOrganizer: !!(p.is_organizer || p.organizer),
    }))
    .filter((p) => p.email);
}

const DEFAULT_PRICING_KEYWORDS = ['pricing', 'price', 'cost', '$', 'per year', '/year', 'annual', 'quote', 'budget'];

function detectPricing(notes) {
  const hay = [
    notes.summary, notes.ai_summary,
    JSON.stringify(notes.key_points || notes.highlights || []),
    notes.transcript_text || '',
  ].join(' ').toLowerCase();
  const keywords = (config.pricing.keywords && config.pricing.keywords.length)
    ? config.pricing.keywords
    : DEFAULT_PRICING_KEYWORDS;
  return keywords.some((k) => hay.includes(String(k).toLowerCase()));
}

function callSequence(meeting, primary, priorMeetings) {
  const company = (primary && primary.company) || '';
  const prior = Array.isArray(priorMeetings) ? priorMeetings : (priorMeetings?.results || priorMeetings?.meetings || []);
  if (!prior.length || !company) return 1;
  const thisStart = new Date(meeting.start_at || meeting.start_time || meeting.scheduled_start || Date.now()).getTime();
  const thisId = meeting.uuid || meeting.id;
  const earlier = prior.filter((m) => {
    const t = new Date(m.start_at || m.start_time || m.scheduled_start || 0).getTime();
    const parts = m.attendees || m.participants || [];
    const sameCo = parts.some((pp) =>
      (pp.company || pp.organization || '').toLowerCase() === company.toLowerCase() ||
      (pp.email && !isInternalEmail(pp.email)));
    return t < thisStart && sameCo && (m.uuid || m.id) !== thisId;
  });
  return earlier.length + 1;
}

// meeting = raw Avoma meeting, notes = raw Avoma notes, priorMeetings = raw list.
export function classifyMeeting({ meeting, notes = {}, priorMeetings = [] }) {
  const participants = participantsOf(meeting);
  const externals = participants.filter((p) => !isInternalEmail(p.email));
  const isExternal = externals.length > 0;
  const primary = externals.find((p) => !p.isOrganizer && p.title) || externals[0] || null;

  const ownerEmail = (meeting.organizer_email || meeting.host_email || meeting.user?.email || '').toLowerCase();
  const ownerName = meeting.organizer_name || meeting.host_name || meeting.user?.name || '';

  const pricingDiscussed = detectPricing(notes);
  const seq = callSequence(meeting, primary, priorMeetings);

  const norm = {
    summary: notes.summary || notes.ai_summary || '',
    keyPoints: notes.key_points || notes.highlights || [],
    painPoints: notes.pain_points || [],
    questions: notes.questions || [],
    nextSteps: notes.next_steps || [],
    actionItems: notes.action_items || [],
    aeCommitments: notes.ae_commitments || notes.commitments || [],
  };

  return {
    meeting_uuid: meeting.uuid || meeting.id,
    meeting_title: meeting.subject || meeting.title || 'Meeting',
    meeting_start: meeting.start_at || meeting.start_time || meeting.scheduled_start || null,
    meeting_url: config.avomaMeetingBaseUrl + (meeting.uuid || meeting.id || ''),
    owner_email: ownerEmail,
    owner_name: ownerName,
    prospect_name: primary?.name || '',
    prospect_first_name: (primary?.name || '').split(' ')[0] || '',
    prospect_title: primary?.title || '',
    prospect_email: primary?.email || '',
    prospect_company: primary?.company || '',
    external_participants: externals,
    is_external: isExternal,
    call_sequence: seq,
    reply_mode: seq > 1 ? 'reply_in_thread' : 'new_email',
    pricing_discussed: pricingDiscussed,
    incomplete_notes: !norm.summary,
    meeting: norm,
  };
}
