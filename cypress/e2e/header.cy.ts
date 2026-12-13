describe('Pasek nawigacji', () => {
  it('mieści linki, wyszukiwarkę i e-mail w jednym wierszu', () => {
    cy.viewport(992, 900);
    cy.visit('/kontakt');
    cy.document().then(doc => doc.fonts.ready);
    for (const width of [992, 1000, 1199, 1200, 1440]) {
      cy.viewport(width, 900);
      cy.get('#topnav .topnav-bg').should(bar => {
        const bounds = bar[0].getBoundingClientRect();
        const items = bar.find('.navigation-menu a, .search-toggle, .topnav-email');
        expect(items).to.have.length(7);
        let right = bounds.left;
        for (const item of items.toArray()) {
          const rect = item.getBoundingClientRect();
          expect(rect.width).to.be.greaterThan(0);
          expect(rect.left).to.be.at.least(right);
          expect(rect.bottom).to.be.at.most(bounds.bottom);
          expect(rect.right).to.be.at.most(bounds.right);
          right = rect.right;
        }
      });
    }
  });
});
