Pod::Spec.new do |s|
  s.name           = 'SovrelP2p'
  s.version        = '0.1.0'
  s.summary        = 'Sovrel data-only WebRTC capability and permission bridge'
  s.description    = 'Data-only P2P capability, lifecycle and local-network policy bridge.'
  s.author         = 'Sovrel'
  s.homepage       = 'https://github.com/piqiuni/ai-agent-workspace'
  s.license        = { :type => 'MIT' }
  s.platforms      = { :ios => '16.4' }
  s.source         = { :git => 'https://github.com/piqiuni/ai-agent-workspace' }
  s.static_framework = true
  s.swift_version  = '5.9'
  s.source_files   = '**/*.{swift,h}'
  s.dependency 'ExpoModulesCore'
  s.frameworks     = 'Network', 'UIKit'
end
