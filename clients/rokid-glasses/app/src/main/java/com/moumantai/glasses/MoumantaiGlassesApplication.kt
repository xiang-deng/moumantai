package com.moumantai.glasses

import android.app.Application
import com.moumantai.glasses.state.SettingsRepository

class MoumantaiGlassesApplication : Application() {
    lateinit var settings: SettingsRepository
        private set

    override fun onCreate() {
        super.onCreate()
        settings = SettingsRepository(this)
    }
}
