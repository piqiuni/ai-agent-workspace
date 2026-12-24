Pod::Spec.new do |s|
  s.name           = 'SovrelMobileSecurity'
  s.version        = '0.1.0'
  s.summary        = 'Sovrel native identity, secure state and Noise runtime'
  s.description    = 'Hardware-capable secure storage boundary for Sovrel Mobile.'
  s.author         = 'Sovrel'
  s.homepage       = 'https://github.com/piqiuni/ai-agent-workspace'
  s.license        = { :type => 'MIT' }
  s.platforms      = { :ios => '16.4' }
  s.source         = { :git => 'https://github.com/piqiuni/ai-agent-workspace' }
  s.static_framework = true
  s.swift_version  = '5.9'
  s.source_files   = '**/*.{swift,h}'
  s.preserve_paths = ['../core/**/*', '../scripts/*.mjs', '**/*.h']
  s.dependency 'ExpoModulesCore'
  s.frameworks     = 'Security', 'CryptoKit'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'LIBRARY_SEARCH_PATHS' => '"${PODS_TARGET_SRCROOT}/build"',
    'OTHER_LDFLAGS' => '-lsovrel_mobile_security_core',
  }
  s.user_target_xcconfig = {
    'LIBRARY_SEARCH_PATHS' => '$(inherited) "${PODS_ROOT}/../../modules/sovrel-mobile-security/ios/build"',
    'OTHER_LDFLAGS' => '$(inherited) -lsovrel_mobile_security_core',
  }
  s.script_phase = {
    :name => 'Build Sovrel native core',
    :script => 'node "${PODS_TARGET_SRCROOT}/../scripts/build-ios-core.mjs" "${PLATFORM_NAME}" "${ARCHS}"',
    :execution_position => :before_compile,
  }
end
