/**
 * The desk's search JQL (W3-A, Astra's third review, 5.1): the filter is kept to the desk's space and
 * its sort order moved to the end. An "order by" inside a quoted phrase is part of the filter, not
 * its sort order (Astra's third review, 5.1 qualification and rank 9).
 */
import { describe, expect, it } from 'vitest';
import { deskSearchJql, filterOnly } from '../../src/services/desk/sync';

describe('the desk search JQL', () => {
  it('keeps the filter and its sort order', () => {
    expect(deskSearchJql('labels = x ORDER BY created ASC', '10000')).toBe('project = 10000 AND (labels = x) ORDER BY created ASC');
    expect(deskSearchJql('', '10000')).toBe('project = 10000');
    expect(deskSearchJql('ORDER BY rank', '10000')).toBe('project = 10000 ORDER BY rank');
  });

  it('never takes "order by" inside a quoted phrase for the sort order', () => {
    const jql = 'summary ~ "order by date" AND labels = x ORDER BY created ASC';
    expect(filterOnly(jql)).toBe('summary ~ "order by date" AND labels = x');
    expect(deskSearchJql(jql, '10000')).toBe('project = 10000 AND (summary ~ "order by date" AND labels = x) ORDER BY created ASC');
    expect(deskSearchJql("text ~ 'sort order by priority'", '10000')).toBe("project = 10000 AND (text ~ 'sort order by priority')");
    expect(deskSearchJql('summary ~ "say \\"order by\\" here" ORDER BY key', '10000')).toBe('project = 10000 AND (summary ~ "say \\"order by\\" here") ORDER BY key');
  });
});
