import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Radar } from 'lucide-react';
import { availability, careerProfile, createExcerpt, terms, type CareerDetails, type CareerProfile, type ProfileSnapshot } from '@/src/storage/careerProfile';
import { deleteResume, downloadResume, observeResume, RESUME_LIMIT, saveResume, viewResume, type ResumeRecord } from '@/src/storage/resume';
import { Button } from '@/src/ui/Primitives';

const STAGES = ['Student', 'Recent graduate / Fresher', 'Early-career professional', 'Career switcher', 'Other'];
const TYPES = ['Internship', 'Full-time', 'Graduate program', 'Apprenticeship', 'Part-time', 'Freelance or contract'];
const WORK = ['Remote', 'Hybrid', 'On-site', 'Flexible'];
const STEPS = ['About you', 'Career goals', 'Your work', 'Resume and review'];
const SECTIONS = ['Personal information', 'Career stage and education', 'Career goals', 'Technical skills',
  'Projects', 'Experience', 'Professional links', 'Resume', 'Privacy and personalization'];
const newProject = () => ({ name: '', description: '', technologies: [], engineering_problems: '', achievements: '',
  portfolio_url: '', github_url: '', demo_url: '' });
const newExperience = () => ({ organization: '', role: '', kind: 'Internship', start: null, end: null, description: '', contributions: '' });

function Terms({ label, value, change }: { label: string; value: string[]; change: (values: string[]) => void }) {
  const [text, setText] = useState(value.join(', '));
  useEffect(() => { if (terms(text).join('\n') !== value.join('\n')) setText(value.join(', ')); }, [value]);
  return <label>{label}<input value={text} maxLength={1800}
    onChange={event => { setText(event.target.value); change(terms(event.target.value)); }} /></label>;
}

function Choices({ label, options, selected, change }: { label: string; options: string[]; selected: string[]; change: (values: string[]) => void }) {
  return <fieldset><legend>{label}</legend><div className="career-choices">{options.map(option =>
    <label key={option}><input type="checkbox" checked={selected.includes(option)} onChange={event =>
      change(event.target.checked ? [...selected, option] : selected.filter(value => value !== option))} /> {option}</label>)}</div></fieldset>;
}

export function ResumePanel() {
  const picker = useRef<HTMLInputElement>(null);
  const [resume, setResume] = useState<ResumeRecord>();
  const [error, setError] = useState('');
  const [status, setStatus] = useState('Checking local resume storage…');
  const [busy, setBusy] = useState(false);
  const [readAttempt, setReadAttempt] = useState(0);

  useEffect(() => observeResume(value => {
    setResume(value);
    setStatus(previous => previous === 'Checking local resume storage…' ? '' : previous);
  }, problem => {
    setError(problem.message);
    setStatus('');
  }), [readAttempt]);

  async function run(message: string, work: () => Promise<void>) {
    setBusy(true); setError(''); setStatus(message);
    try { await work(); }
    catch (problem) {
      setStatus('');
      setError(problem instanceof Error ? problem.message : 'The resume operation failed. Try again.');
    } finally { setBusy(false); }
  }

  return <section aria-label="Local PDF resume">
    <p>Optional PDF, up to {RESUME_LIMIT / (1024 * 1024)} MB. The file stays in this Chrome profile. Attach it manually in Gmail if needed.</p>
    {resume && <p><strong>{resume.filename}</strong> · {(resume.size / 1024).toFixed(1)} KB · {new Date(resume.uploadedAt).toLocaleDateString()} · {resume.version}</p>}
    <div className="tracker-actions">
      <Button disabled={busy} onClick={() => picker.current?.click()}>{resume ? 'Replace PDF' : 'Upload resume'}</Button>
      <input ref={picker} type="file" hidden aria-label="Choose a resume PDF" accept=".pdf,application/pdf" disabled={busy} onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        if (!file) return;
        void run('Checking the PDF…', async () => {
          const saved = await saveResume(file, () => setStatus('Saving the PDF in Chrome…'));
          setResume(saved);
          setStatus('Resume saved locally.');
        });
      }} />
      {resume && <>
        <Button disabled={busy} onClick={() => void viewResume(resume)
          .catch(() => setError('Could not open the local PDF viewer. Try downloading the PDF.'))}>View</Button>
        <Button disabled={busy} onClick={() => {
          try { downloadResume(resume); }
          catch { setError('Could not start the download. Reopen InternRadar and retry.'); }
        }}>Download</Button>
        <Button disabled={busy} onClick={() => {
          if (window.confirm('Delete this locally stored PDF?')) void run('Deleting the PDF…', async () => {
            await deleteResume();
            setResume(undefined);
            setStatus('Resume deleted from this Chrome profile.');
          });
        }}>Delete PDF</Button>
      </>}
    </div>
    {status && <p role="status">{status}</p>}
    {error && <div><p role="alert">{error}</p><Button disabled={busy} onClick={() => {
      setError('');
      setStatus('Checking local resume storage…');
      setReadAttempt(attempt => attempt + 1);
    }}>Check local storage</Button></div>}
  </section>;
}

export function CareerSetup({ setup, exit }: { setup: boolean; exit: () => void }) {
  const [snapshot, setSnapshot] = useState<ProfileSnapshot>();
  const [draft, setDraft] = useState<CareerProfile>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState(0);
  const [section, setSection] = useState<string>();
  const load = async () => {
    setError('');
    try {
      const result = await careerProfile(); setSnapshot(result);
      setDraft(result.profile);
      setStep(result.profile.career.onboarding_status === 'in_progress' ? result.profile.career.current_step : 0);
    } catch (problem) { setError(String((problem as Error).message)); }
  };
  useEffect(() => { void load(); }, []);
  async function save(profile: CareerProfile, done?: () => void) {
    if (!snapshot || busy) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await careerProfile({ ...snapshot, profile });
      setSnapshot(result); setDraft(result.profile); setNotice('Saved locally.'); done?.();
    } catch (problem) { setError((problem as Error).message); }
    finally { setBusy(false); }
  }
  if (!draft) return <section className="career-page"><h2>Career profile</h2>
    <p role={error ? 'alert' : 'status'}>{error || 'Loading local profile…'}</p>
    <div className="tracker-actions"><Button onClick={() => void load()}>Retry</Button><Button onClick={exit}>Open workspace</Button></div>
    {!setup && <ResumePanel />}
  </section>;
  const c = draft.career;
  const patch = (value: Partial<CareerProfile>) => setDraft(previous => previous && ({ ...previous, ...value }));
  const career = (value: Partial<CareerDetails>) => setDraft(previous => previous && ({ ...previous, career: { ...previous.career, ...value } }));
  const field = (key: 'full_name' | 'display_name' | 'email' | 'institution' | 'degree' | 'field_of_study' |
    'study_year' | 'current_role' | 'availability' | 'season' | 'github' | 'linkedin' | 'portfolio' | 'website', label: string, type = 'text') =>
    <label>{label}<input value={c[key]} maxLength={type === 'url' ? 400 : type === 'email' ? 254 : 120}
      type={type} onChange={event => career({ [key]: event.target.value })} /></label>;
  const personal = <div className="tracker-filters">{field('full_name', 'Full name')}{field('email', 'Email address', 'email')}{field('display_name', 'Preferred display name')}</div>;
  const education = <>
    <label>Career stage<select value={c.stage} onChange={event => career({ stage: event.target.value })}><option value="">Choose a career stage</option>
      {STAGES.map(value => <option key={value}>{value}</option>)}</select></label>
    <div className="tracker-filters">{['Student', 'Recent graduate / Fresher'].includes(c.stage) ? <>
      {field('institution', 'College or university')}{field('degree', 'Degree')}{field('field_of_study', 'Field of study')}
      <label>Graduation year<input type="number" min={1900} max={2100} value={c.graduation_year ?? ''} onChange={event =>
        career({ graduation_year: event.target.value ? Number(event.target.value) : null })} /></label>{field('study_year', 'Current year of study')}
    </> : c.stage && <>{field('current_role', 'Current role')}<label>Years of experience<input type="number" min={0} max={70} step="0.5"
      value={c.years_experience ?? ''} onChange={event => career({ years_experience: event.target.value ? Number(event.target.value) : null })} /></label></>}</div>
    {draft.education && <p className="muted">Existing education note · {draft.education}</p>}
  </>;
  const goals = <>
    <Choices label="Opportunity types" options={TYPES} selected={c.opportunity_types} change={opportunity_types => career({ opportunity_types })} />
    <div className="tracker-filters">
      <Terms label="Target roles" value={draft.roles} change={roles => patch({ roles })} />
      <Terms label="Interests (e.g. design, data engineering, operations)" value={c.interests} change={interests => career({ interests })} />
      <Terms label="Preferred cities" value={c.cities} change={cities => career({ cities })} />
      <Terms label="Preferred countries" value={c.countries} change={countries => career({ countries })} />
      <Terms label="Preferred industries" value={draft.industries} change={industries => patch({ industries })} />
      {field('availability', 'Availability (e.g. immediately)')}{field('season', 'Preferred season')}
      <label>Earliest start date<input type="date" value={c.start_date ?? ''} onChange={event => career({ start_date: event.target.value || null })} /></label>
    </div>
    <Choices label="Work arrangements" options={WORK} selected={c.work_modes} change={work_modes => career({ work_modes })} />
    <Choices label="Preferred company stages" options={['Early-stage', 'Growth-stage', 'Established']} selected={draft.stages}
      change={stages => patch({ stages })} />
    <label><input type="checkbox" checked={c.relocate} onChange={event => career({ relocate: event.target.checked })} /> Open to relocation</label>
    <label><input type="checkbox" checked={c.flexible_location} onChange={event => career({ flexible_location: event.target.checked })} /> Flexible location</label>
  </>;
  const skills = <><Terms label="Skills (comma-separated)" value={c.skills} change={skills => career({ skills })} />
    {!!c.skills.length && <ul className="career-skills">{c.skills.map(skill => <li key={skill}><button type="button" className="text-button"
      aria-label={`Remove ${skill}`} onClick={() => career({ skills: c.skills.filter(value => value !== skill) })}>{skill} ×</button></li>)}</ul>}</>;
  const projects = <>
    {draft.projects.map((project, index) => {
      const change = (value: Partial<typeof project>) => patch({ projects: draft.projects.map((item, i) => i === index ? { ...item, ...value } : item) });
      return <details key={index} open><summary>{project.name || 'New project'}</summary>
        <label>Name<input maxLength={120} value={project.name} onChange={event => change({ name: event.target.value })} /></label>
        <label>Description<textarea maxLength={800} value={project.description} onChange={event => change({ description: event.target.value })} /></label>
        <Terms label="Technologies" value={project.technologies} change={technologies => change({ technologies })} />
        <div className="tracker-filters">{(['github_url', 'demo_url', 'portfolio_url'] as const).map((key, i) => <label key={key}>
          {['GitHub repository', 'Live demo', 'Portfolio URL'][i]}<input type="url" maxLength={400} value={project[key]} onChange={event => change({ [key]: event.target.value })} /></label>)}</div>
        <label>Achievement or contribution<textarea maxLength={800} value={project.achievements} onChange={event => change({ achievements: event.target.value })} /></label>
        <Button onClick={() => patch({ projects: draft.projects.filter((_, i) => index !== i) })}>Remove project</Button>
      </details>;
    })}
    <Button disabled={draft.projects.length >= 12} onClick={() => patch({ projects: [...draft.projects, newProject()] })}>Add project</Button>
  </>;
  const experience = <>
    {draft.employment && <p className="muted">Existing experience note · {draft.employment}</p>}
    {c.experience.map((item, index) => {
      const change = (value: Partial<typeof item>) => career({ experience: c.experience.map((record, i) => i === index ? { ...record, ...value } : record) });
      return <details key={index} open><summary>{item.organization || 'New experience'}</summary>
        <div className="tracker-filters">
          <label>Organization<input maxLength={120} value={item.organization} onChange={event => change({ organization: event.target.value })} /></label>
          <label>Role<input maxLength={120} value={item.role} onChange={event => change({ role: event.target.value })} /></label>
          <label>Type<select value={item.kind} onChange={event => change({ kind: event.target.value })}>
            {['Internship', 'Employment', 'Volunteering', 'Research', 'Freelance', 'Other'].map(value => <option key={value}>{value}</option>)}</select></label>
          <label>Start<input type="date" value={item.start ?? ''} onChange={event => change({ start: event.target.value || null })} /></label>
          <label>End<input type="date" min={item.start ?? undefined} value={item.end ?? ''} onChange={event => change({ end: event.target.value || null })} /></label>
        </div>
        <label>Description<textarea maxLength={800} value={item.description} onChange={event => change({ description: event.target.value })} /></label>
        <label>Contributions<textarea maxLength={800} value={item.contributions} onChange={event => change({ contributions: event.target.value })} /></label>
        <Button onClick={() => career({ experience: c.experience.filter((_, i) => index !== i) })}>Remove experience</Button>
      </details>;
    })}
    <Button disabled={c.experience.length >= 12} onClick={() => career({ experience: [...c.experience, newExperience()] })}>Add experience</Button>
  </>;
  const links = <div className="tracker-filters">{field('github', 'GitHub', 'url')}{field('linkedin', 'LinkedIn', 'url')}
    {field('portfolio', 'Portfolio', 'url')}{field('website', 'Personal website', 'url')}</div>;
  const privacy = <>
    <p>Your career profile is stored in the local backend. Your PDF is stored separately in Chrome. Gmail authorization is independent.</p>
    <label><input type="checkbox" checked={c.local_template} onChange={event => career({ local_template: event.target.checked })} /> Use my profile in local email templates</label>
    <label>Email signature<textarea maxLength={300} value={c.signature} onChange={event => career({ signature: event.target.value })} /></label>
    <label>Optional AI personalization excerpt<textarea rows={5} maxLength={1200} value={draft.research_excerpt}
      onChange={event => patch({ research_excerpt: event.target.value })} /></label>
    <Button onClick={() => patch({ research_excerpt: createExcerpt(draft) })}>Build excerpt locally</Button>
    <p>You can edit this excerpt. Each AI request requires approval of the exact text. Your PDF stays local.</p>
    {!setup && <Button onClick={() => {
      if (!window.confirm('Delete your career and technical profile? Your applications, drafts and resume will remain.')) return;
      const empty = { career: { onboarding_status: 'limited' } } as CareerProfile;
      void save(empty, () => setSection(undefined));
    }}>Delete local profile</Button>}
  </>;
  const inputSections: Record<string, ReactNode> = Object.fromEntries(SECTIONS.map((label, i) =>
    [label, [personal, education, goals, skills, projects, experience, links, null, privacy][i]]));
  const sectionSummaries = [
    [c.display_name || c.full_name, c.email],
    [c.stage, c.degree || c.current_role, c.institution],
    [...draft.roles, ...c.opportunity_types, ...c.cities, ...c.countries],
    [...new Set([...c.skills, ...draft.languages, ...draft.frameworks])],
    draft.projects.map(project => project.name),
    c.experience.map(item => [item.role, item.organization].filter(Boolean).join(' at ')),
    [c.github && 'GitHub', c.linkedin && 'LinkedIn', c.portfolio && 'Portfolio', c.website && 'Website'],
    ['Stored in this browser profile'],
    [c.local_template ? 'Local email personalization enabled' : 'Neutral email templates',
      draft.research_excerpt && 'AI sharing excerpt saved'],
  ];
  const progress = (next: number, done?: () => void) => save({ ...draft, career: { ...c, current_step: next, onboarding_status: 'in_progress' } },
    () => { setStep(next); done?.(); });

  return <section className="career-page">
    {error && <div role="alert">{error}{error.includes('another window') && <Button onClick={() => {
      if (window.confirm('Discard unsaved edits and load the latest saved profile?')) void load();
    }}>Load latest saved profile</Button>}</div>}
    {notice && <p role="status">{notice}</p>}
    {!setup ? <>
      <p>Choose a section to edit. Saved changes are available across InternRadar.</p>
      {SECTIONS.map((label, index) => <section className="career-section" key={label}>
        {label === 'Resume' ? <><div className="section-heading"><h2>Resume</h2></div><ResumePanel /></> : <>
        <div className="section-heading"><h2>{label}</h2>{section !== label && <Button disabled={!!section} onClick={() => setSection(label)}>Edit</Button>}</div>
        {section !== label && <p className="muted">{(sectionSummaries[index] ?? []).filter(Boolean).join(' · ') || 'Not specified'}</p>}
        {section === label && <form onSubmit={event => { event.preventDefault(); void save(draft, () => setSection(undefined)); }}>
          {inputSections[label]}
          <div className="tracker-actions"><Button onClick={() => { setDraft(snapshot?.profile); setSection(undefined); setError(''); }}>Cancel</Button>
            <Button primary type="submit" disabled={busy}>Save section</Button></div>
        </form>}
        </>}
      </section>)}
    </> : step === 0 ? <>
      <div className="brand-lockup"><Radar size={20} aria-hidden="true" /> InternRadar</div>
      <h2>Find work worth doing</h2>
      <p>Discover startups, research opportunities, and organize your career journey.</p>
      <p>Your profile and resume stay on this device. You choose what to share in each optional AI request.</p>
      <div className="tracker-actions">
        <Button primary disabled={busy} onClick={() => void progress(1)}>Get started</Button>
        <Button disabled={busy} onClick={() => void save({ ...draft, career: { ...c, onboarding_status: 'limited' } }, exit)}>Continue with limited setup</Button>
      </div>
    </> : <>
      <p className="eyebrow">Step {step} of 4</p><h2 tabIndex={-1} key={step}>{STEPS[step - 1]}</h2>
      <form onSubmit={event => {
        event.preventDefault();
        if (step < 4) void progress(step + 1);
        else void save({ ...draft, career: { ...c, onboarding_status: 'completed', current_step: 4 } }, exit);
      }}>
        {step === 1 && <>{personal}{education}</>}
        {step === 2 && goals}
        {step === 3 && <>{skills}<details><summary>Projects</summary>{projects}</details><details><summary>Experience</summary>{experience}</details>
          <details><summary>Professional links</summary>{links}</details></>}
        {step === 4 && <><ResumePanel /><h3>Review your profile</h3>
          <dl>{[
            ['Personal details', [c.full_name, c.email].filter(Boolean).join(' · ')], ['Career stage', c.stage],
            ['Education', [c.institution, c.degree, c.field_of_study, c.graduation_year].filter(Boolean).join(' · ')],
            ['Target roles', draft.roles.join(', ')], ['Preferred locations', [...c.cities, ...c.countries].join(', ')],
            ['Availability', availability(c)], ['Skills', c.skills.join(', ')], ['Projects', draft.projects.map(p => p.name).filter(Boolean).join(', ')],
            ['Professional links', [c.github, c.linkedin, c.portfolio, c.website].filter(Boolean).join(' · ')],
          ].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value || 'Not specified'}</dd></div>)}</dl></>}
        <div className="tracker-actions">
          <Button disabled={busy} onClick={() => step === 1 ? setStep(0) : setStep(step - 1)}>Back</Button>
          <Button disabled={busy} onClick={() => void progress(step, exit)}>Save and exit</Button>
          {step < 4 && <Button disabled={busy} onClick={() => {
            if (snapshot) void save({ ...snapshot.profile, career: { ...snapshot.profile.career,
              current_step: step + 1, onboarding_status: 'in_progress' } }, () => setStep(step + 1));
          }}>Skip this section</Button>}
          <Button primary type="submit" disabled={busy}>{step === 4 ? 'Finish setup and open workspace' : 'Continue'}</Button>
        </div>
      </form>
    </>}
  </section>;
}
