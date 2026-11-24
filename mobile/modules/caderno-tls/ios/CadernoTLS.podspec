Pod::Spec.new do |s|
  s.name = 'CadernoTLS'
  s.version = '0.1.0'
  s.summary = 'Leaf certificate pinning for Caderno LAN routes.'
  s.homepage = 'https://github.com/BarretoDiego/caderno'
  s.license = 'AGPL-3.0-or-later'
  s.author = 'Diego Barreto'
  s.source = { :git => s.homepage }
  s.platforms = { :ios => '15.1' }
  s.swift_version = '5.9'
  s.static_framework = true
  s.source_files = '**/*.swift'
  s.dependency 'ExpoModulesCore'
end
