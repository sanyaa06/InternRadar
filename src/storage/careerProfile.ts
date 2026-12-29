import { useEffect, useState } from 'react';

export interface Experience {
  organization: string; role: string; kind: string; start: string | null; end: string | null;
  description: string; contributions: string;
}
export interface Project {
  name: string; description: string; technologies: string[]; engineering_problems: string;
  achievements: string; portfolio_url: string; github_url: string; demo_url: string;
}
export interface CareerDetails {
  schema_version: number;
  full_name: string; display_name: string; email: string; stage: string;
  institution: string; degree: string; field_of_study: string; graduation_year: number | null;
  study_year: string; current_role: string; years_experience: number | null;
  opportunity_types: string[]; interests: string[]; cities: string[]; countries: string[]; work_modes: string[];
  flexible_location: boolean; relocate: boolean; availability: string; season: string; start_date: string | null;
  skills: string[]; experience: Experience[];
  github: string; linkedin: string; portfolio: string; website: string; signature: string; local_template: boolean;
  onboarding_status: 'new' | 'in_progress' | 'limited' | 'completed'; current_step: number;
}
export interface CareerProfile {
  career: CareerDetails; projects: Project[]; research_excerpt: string;
  roles: string[]; languages: string[]; frameworks: string[]; domains: string[]; industries: string[];
  stages: string[]; locations: string[]; learning: string[]; exclusions: string[];
  employment: string; education: string; remote: string; company_size: number | null;
}
export interface ProfileSnapshot { profile: CareerProfile; revision: string; existing: boolean }
const PROFILE_URL = 'http://127.0.0.1:8000/api/v1/career-profile';
const PROFILE_CHANGE = 'internradar_career_profile_change';

export async function careerProfile(update?: ProfileSnapshot): Promise<ProfileSnapshot> {
  const response = await fetch(PROFILE_URL, {
    signal: AbortSignal.timeout(8000),
    ...(update ? { method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profile: update.profile, revision: update.revision }) } : {}),
  }).catch(() => { throw new Error('Start the local backend, then retry. Your open form has kept its changes.'); });
  const data = await response.json();
  if (!response.ok) {
    const issues = Array.isArray(data.detail) ? data.detail.map((item: { loc?: string[]; msg?: string }) =>
      `${item.loc?.at(-1)?.replaceAll('_', ' ') ?? 'Profile'} · ${item.msg ?? 'Invalid field'}`).join(' ') : data.detail;
    throw new Error(issues || 'Could not save the career profile.');
  }
  if (update) void browser.storage.local.set({ [PROFILE_CHANGE]: data.revision }).catch(() => undefined);
  return data;
}

export function useCareerProfile(enabled = true) {
  const [snapshot, setSnapshot] = useState<ProfileSnapshot>();
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let revision = 0;
    const read = () => {
      const request = ++revision;
      void careerProfile().then(value => { if (active && request === revision && value?.profile?.career) setSnapshot(value); }).catch(() => undefined);
    };
    const changed = (changes: Record<string, unknown>) => { if (changes[PROFILE_CHANGE]) read(); };
    const events = typeof browser === 'undefined' ? undefined : browser.storage?.onChanged;
    events?.addListener(changed);
    read();
    return () => { active = false; events?.removeListener(changed); };
  }, [enabled]);
  return snapshot;
}

export function terms(text: string) {
  const seen = new Set<string>();
  return text.split(/[,\n]/).map(value => value.trim()).filter(value => {
    const key = value.normalize('NFKC').toLocaleLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function availability(career: CareerDetails) {
  return [career.availability, career.start_date, career.season].filter(Boolean).join(' · ');
}

export function createExcerpt(profile: CareerProfile) {
  const c = profile.career;
  return [
    c.full_name && `Name: ${c.full_name}`,
    c.stage && `Career stage: ${c.stage}`,
    profile.roles.length && `Target roles: ${profile.roles.join(', ')}`,
    c.skills.length && `Skills: ${c.skills.slice(0, 12).join(', ')}`,
    ...profile.projects.filter(p => p.name).slice(0, 2).map(p => `Project: ${p.name}${p.description ? ` — ${p.description.slice(0, 160)}` : ''}`),
    ...c.experience.filter(e => e.role).slice(0, 1).map(e => `Experience: ${e.role}${e.description ? ` — ${e.description.slice(0, 160)}` : ''}`),
    availability(c) && `Availability: ${availability(c)}`,
  ].filter(Boolean).join('\n').slice(0, 1200);
}
