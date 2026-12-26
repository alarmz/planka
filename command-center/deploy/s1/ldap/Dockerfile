# Test directory for AD login (ADR-0023 §2.7): OpenLDAP + the AD attributes the Engine reads, LDAPS only. Test stacks only;
# holds synthetic accounts and nothing else.
# Same digest-pinned base as the Engine image (deploy/s1/engine/Dockerfile), so no further image has to be pulled.
# INTEGRATOR: pin the slapd / ldap-utils versions of that base's Debian release here (repo rule: no floating versions);
# this file was written without network access, so the exact version strings could not be looked up.
FROM python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016
RUN apt-get update -qq \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends slapd ldap-utils \
 && rm -rf /var/lib/apt/lists/* /etc/ldap/slapd.d /var/lib/ldap/* \
 && mkdir -p /opt/cc-ldap /run/cc-ldap /var/lib/cc-ldap
COPY --chown=root:root ad.schema slapd.conf.tmpl users.ldif entrypoint.sh ctl.sh /opt/cc-ldap/
RUN chmod 0444 /opt/cc-ldap/ad.schema /opt/cc-ldap/slapd.conf.tmpl /opt/cc-ldap/users.ldif \
 && chmod 0555 /opt/cc-ldap/entrypoint.sh /opt/cc-ldap/ctl.sh
EXPOSE 636
ENTRYPOINT ["/opt/cc-ldap/entrypoint.sh"]
