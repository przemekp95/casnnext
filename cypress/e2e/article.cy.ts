describe('Artykuł i 404', () => {
  it('Nieistniejący slug renderuje stronę 404', () => {
    cy.visit('/analizy/nieistniejacy-slug-xyz', { failOnStatusCode: false });
    cy.title().should('include', 'Nie znaleziono artykułu');
    cy.get('meta[name="robots"][content="noindex"]').should('exist');
  });

  it('Istniejący artykuł zwraca HTTP 200', () => {
    // Use a slug that exists in the database
    const existingSlug = 'wot-balcerowski';
    cy.request(`/analizy/${existingSlug}`).its('status').should('eq', 200);
  });

  it('API: zwraca analizę o podanym slugu', () => {
    cy.request('/api/analyses/wot-balcerowski').then(({ status, body }) => {
      expect(status).to.eq(200);
      expect(body.slug).to.eq('wot-balcerowski');
    });
  });

  it('API: nieistniejący artykuł zwraca HTTP 404', () => {
    cy.request({
      url: '/api/analyses/nieistniejacy-slug-xyz',
      failOnStatusCode: false,
    }).then(({ status, body }) => {
      expect(status).to.eq(404);
      expect(body).to.deep.equal({ error: 'Analysis not found' });
    });
  });
});
