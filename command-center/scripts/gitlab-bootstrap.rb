# ADR-0018 §2: idempotent GitLab sandbox bootstrap, run by scripts/gitlab-up.sh through `gitlab-rails runner`.
# Prints KEY=VALUE lines on stdout ONLY for tokens it had to (re)create; gitlab-up.sh appends them to the 0600 env file.
# Synthetic identities only. Never prints anything else that is secret.
require 'securerandom'

out = []
expires = Date.today + 300

settings = ApplicationSetting.current
settings.update!(signup_enabled: false, allow_local_requests_from_web_hooks_and_services: true,
                 usage_ping_enabled: false, auto_devops_enabled: false)

root = User.find_by_username!('root')
want = ENV.fetch('CC_WANT', '').split(',')

def pat(user, name, scopes, expires)
  user.personal_access_tokens.active.where(name: name).find_each(&:revoke!)
  t = user.personal_access_tokens.create!(name: name, scopes: scopes, expires_at: expires)
  t.token
end

if want.include?('root')
  out << "CC_GITLAB_ROOT_TOKEN=#{pat(root, 'cc-bootstrap', %w[api create_runner], expires)}"
end

broker = User.find_by_username('cc-broker')
unless broker
  broker = Users::CreateService.new(root, username: 'cc-broker', name: 'CC Git Broker', email: 'cc-broker@cc-test.invalid',
                                    password: SecureRandom.hex(24) + 'Aa1!', skip_confirmation: true,
                                    organization_id: Organizations::Organization.first.id).execute.payload[:user]
  raise "broker not created" unless broker&.persisted?
end
if want.include?('broker')
  out << "CC_GITLAB_BROKER_TOKEN=#{pat(broker, 'cc-broker', %w[api write_repository], expires)}"
end

# A reviewer-only identity: reads MRs and posts notes, no write_repository (G4-002 cross-identity review notes).
reviewer = User.find_by_username('cc-reviewer')
unless reviewer
  reviewer = Users::CreateService.new(root, username: 'cc-reviewer', name: 'CC Reviewer', email: 'cc-reviewer@cc-test.invalid',
                                      password: SecureRandom.hex(24) + 'Aa1!', skip_confirmation: true,
                                      organization_id: Organizations::Organization.first.id).execute.payload[:user]
  raise "reviewer not created" unless reviewer&.persisted?
end

group = Group.find_by_full_path('cc-sandbox')
unless group
  group = Groups::CreateService.new(root, name: 'cc-sandbox', path: 'cc-sandbox', visibility_level: Gitlab::VisibilityLevel::PRIVATE,
                                    organization_id: Organizations::Organization.first.id).execute
  group = group.payload[:group] if group.respond_to?(:payload)
  raise "group not created" unless group&.persisted?
end

# cc-sandbox/app is the S4 project; cc-sandbox/app2 is a second GitLab project (ADR-0019: several repo targets per Engine).
def sandbox_project(root, group, broker, reviewer, path)
  project = Project.find_by_full_path("cc-sandbox/#{path}")
  unless project
    project = Projects::CreateService.new(root, name: path, path: path, namespace_id: group.id,
                                          visibility_level: Gitlab::VisibilityLevel::PRIVATE,
                                          initialize_with_readme: false).execute
    raise "project not created: #{project.errors.full_messages.join(', ')}" unless project.persisted?
  end
  project.add_member(broker, :maintainer)
  project.add_member(reviewer, :reporter)
  project.update!(only_allow_merge_if_pipeline_succeeds: true, remove_source_branch_after_merge: false)
  project
end

project = sandbox_project(root, group, broker, reviewer, 'app')
project2 = sandbox_project(root, group, broker, reviewer, 'app2')

puts "CC_GITLAB_PROJECT_ID=#{project.id}"
puts "CC_GITLAB_PROJECT2_ID=#{project2.id}"
out.each { |l| puts l }
