// Runs for every new commit on main. Jenkins looks for one every two minutes (see jenkins/casc.yaml).
pipeline {
  agent any
  options {
    disableConcurrentBuilds()
    timeout(time: 30, unit: 'MINUTES')
    buildDiscarder(logRotator(numToKeepStr: '20'))
  }
  stages {
    stage('Install') {
      steps {
        bat 'npm --prefix server ci'
        bat 'npm --prefix client ci'
      }
    }
    stage('Build') {
      steps { bat 'npm run build' }
    }
    stage('Test') {
      steps { bat 'npm test' }
    }
    stage('Deploy') {
      steps { bat 'vercel deploy --prod --yes --project %VERCEL_PROJECT% --scope %VERCEL_SCOPE%' }
    }
    stage('Check') {
      steps { bat 'curl --fail --silent --show-error --retry 5 --retry-all-errors --output NUL --write-out "%%{http_code} %%{url_effective}" %WEB_ORIGIN%' }
    }
  }
}
