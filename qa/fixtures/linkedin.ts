type LinkedInCase = {
  name: string; author: string; company: string; role?: string; body: string; slug?: string;
  signal: string; wrapper?: 'like' | 'repost'; skills?: string[]; event?: string;
};

export const linkedInCases: LinkedInCase[] = [
  { name: 'TensorTonic', author: 'Sample Founder', company: 'TensorTonic', role: 'ML Content Engineer', slug: 'sample-founder',
    body: 'TensorTonic is hiring ML Content Engineers.\nRoles: ML Content Engineer\nRequired: Python and Machine Learning.',
    signal: 'Full-time hiring announcement', wrapper: 'like', skills: ['Python'] },
  { name: 'IBM', author: 'Sample Recruiter', company: 'IBM', role: 'Associate System Engineer', slug: 'sample-recruiter',
    body: 'IBM is hiring Associate System Engineers.\nRoles: Associate System Engineer\nRequired: SQL.',
    signal: 'Full-time hiring announcement', wrapper: 'repost' },
  { name: 'FreechargeBiz', author: 'Sample Engineer', company: 'FreechargeBiz', role: 'Senior Software Development Engineer',
    body: 'FreechargeBiz is hiring Java Backend Engineers | Virtual Drive on Sat, 9 Jan\nRoles: Software Development Engineer, Senior Software Development Engineer, Lead Software Development Engineer\nCore Java, Spring Boot, Microservices, SQL, DSA, Multithreading, Concurrency, System design\nKnow a strong Java engineer?',
    signal: 'Full-time hiring announcement', event: 'Sat, 9 Jan' },
  { name: 'Oasis.io', author: 'Sample Intern', company: 'Oasis.io', slug: 'sample-intern',
    body: 'I completed my internship at Oasis.io. I worked on API reliability and wrote a technical retrospective.',
    signal: 'Historical internship experience' },
  { name: 'Chai-found', author: 'Sample Writer', company: 'Chai-found', slug: 'sample-writer',
    body: 'Chai-found raised a seed round. I wrote about engineering work and architecture.',
    signal: 'Funding announcement' },
  { name: 'company mention', author: 'Sample Observer', company: 'Example Studio',
    body: 'Example Studio is a company I read about recently.', signal: 'General company mention' },
  { name: 'technical discussion', author: 'Sample Researcher', company: 'Example Systems',
    body: 'Engineering deep dive: our API and backend architecture.', signal: 'Engineering or technical discussion' },
];

export function linkedinPage(fixture: LinkedInCase, index: number) {
  const name = `<span class="update-components-actor__name"><span aria-hidden="true">${fixture.author}</span><span class="visually-hidden">${fixture.author}</span></span>`;
  const actor = fixture.slug
    ? `<a aria-label="View ${fixture.author}’s profile" href="/in/${fixture.slug}/?trk=fixture">${name}</a>`
    : name;
  const original = `<div class="update-components-actor">${actor}</div>
    <span data-testid="expandable-text-box">${fixture.body.replaceAll('\n', '<br>')}</span>`;
  const wrapper = fixture.wrapper === 'repost'
    ? `<div class="update-components-actor"><a href="/in/sample-reposter/"><span class="update-components-actor__name">Sample Reposter</span></a></div>
      <div class="update-components-mini-update-v2" data-urn="urn:li:activity:${9000 + index}">${original}</div>`
    : `${fixture.wrapper === 'like' ? '<div class="update-components-header"><a href="/in/sample-liker/">Sample Liker</a> liked this</div>' : ''}${original}`;
  return `<!doctype html><html lang="en"><head><title>Sanitized LinkedIn fixture</title></head><body>
    <article data-urn="urn:li:activity:${8000 + index}">${wrapper}</article></body></html>`;
}
