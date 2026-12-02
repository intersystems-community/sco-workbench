import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { NoOrphansDirective, glueElement, glueHints, glueLastWords } from './no-orphans';

const NB = ' ';

describe('no orphans: a hint never ends with a line of one or two words', () => {
  it('joins the last three words of a string, and a second pass changes nothing', () => {
    expect(glueLastWords('The first to choose decides.')).toBe(`The first to${NB}choose${NB}decides.`);
    expect(glueLastWords(glueLastWords('The first to choose decides.'))).toBe(`The first to${NB}choose${NB}decides.`);
    // Short hints are joined whole; leading and trailing spaces are not gaps between words.
    expect(glueLastWords('Edit manually')).toBe(`Edit${NB}manually`);
    expect(glueLastWords('  Close ')).toBe('  Close ');
    expect(glueLastWords('a  b   c d')).toBe(`a  b${NB}c${NB}d`);
    expect(glueLastWords('')).toBe('');
  });

  it('joins across inline elements: a link inside the last words', () => {
    const li = document.createElement('li');
    li.innerHTML = 'Everyone in this <a>workflow role</a>, in their <a>workflow inbox</a>.';
    glueElement(li);
    expect(li.textContent).toBe(`Everyone in this workflow role, in their${NB}workflow${NB}inbox.`);
    // The links stay links.
    expect(li.querySelectorAll('a').length).toBe(2);
    expect(li.querySelectorAll('a')[1]!.textContent).toBe(`workflow${NB}inbox`);
    const p = document.createElement('p');
    p.innerHTML = 'You can also choose in <button>Test</button>.';
    glueElement(p);
    expect(p.textContent).toBe(`You can also choose${NB}in${NB}Test.`);
  });

  it('works line by line in a card, and on tooltip attributes', () => {
    const root = document.createElement('div');
    root.innerHTML = `
      <span class="ni-tip__text ni-card"><span class="ni-card__title">Who gets the task</span>
        <ul class="ni-card__list"><li>To add someone, give them the role.</li><li>One</li></ul>
        <span class="ni-card__foot">In this role: superuser (added on deploy)</span></span>
      <button data-tooltip="Run it on this record at the reference time">x</button>`;
    glueHints(root);
    expect(root.querySelector('.ni-card__title')!.textContent).toBe(`Who gets${NB}the${NB}task`);
    expect(root.querySelectorAll('li')[0]!.textContent).toBe(`To add someone, give${NB}them${NB}the role.`.replace(`the role.`, `the${NB}role.`).replace(`give${NB}them${NB}the${NB}role.`, `give them${NB}the${NB}role.`));
    expect(root.querySelectorAll('li')[1]!.textContent).toBe('One');
    expect(root.querySelector('.ni-card__foot')!.textContent).toBe(`In this role: superuser (added${NB}on${NB}deploy)`);
    expect(root.querySelector('button')!.getAttribute('data-tooltip')).toBe(`Run it on this record at the${NB}reference${NB}time`);
  });

  it('the directive applies it when rendered and again when Angular changes the text', async () => {
    @Component({
      standalone: true,
      imports: [NoOrphansDirective],
      template: `<div appNoOrphans><span class="ni-tip__text">{{ text() }}</span><button [attr.data-tooltip]="tip()">x</button></div>`,
    })
    class HostComponent {
      readonly text = signal('Saved with the decision when you test it.');
      readonly tip = signal('Edit with AI now');
    }
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    await new Promise((r) => setTimeout(r, 0));
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('.ni-tip__text')!.textContent).toBe(`Saved with the decision when${NB}you${NB}test${NB}it.`.replace(`when${NB}you${NB}test${NB}it.`, `when you${NB}test${NB}it.`));
    expect(el.querySelector('button')!.getAttribute('data-tooltip')).toBe(`Edit with${NB}AI${NB}now`);
    fixture.componentInstance.text.set('The members of this role');
    fixture.componentInstance.tip.set('Hide the test');
    fixture.detectChanges();
    await new Promise((r) => setTimeout(r, 0));
    expect(el.querySelector('.ni-tip__text')!.textContent).toBe(`The members${NB}of${NB}this${NB}role`.replace(`members${NB}of`, 'members of'));
    expect(el.querySelector('button')!.getAttribute('data-tooltip')).toBe(`Hide${NB}the${NB}test`);
    TestBed.resetTestingModule();
  });
});
